import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import { inspectNativeQueueWire } from '../packages/cli/assets/launcher/native-queue-wire.mjs'
import { prepareNativeQueueBinding } from '../packages/cli/src/renderer/native-queue-bind-prepare.js'
import { nativeQueuePayloadDigest, nativeQueueTextDigest } from '../packages/cli/src/renderer/native-queue-payload.js'
import { analyzeNativeSubmissionTransforms } from '../packages/codex-adapter/src/native-submission-structure.js'
import { resources } from './fixtures/native-submission-structure.js'

const queuedResource = {
  url: 'app://-/assets/local-queue.js',
  source: `
    async function enqueue(manager,thread,context,newId) {
      return await ((fn)=>fn(context))(next=>manager.sendMessage({
        conversationId:thread,message:{id:newId(),text:next.input,context:next,
          responsesapiClientMetadata:{client_type:'desktop_app'},threadAccess:'local',createdAt:1}
      }));
    }
    globalThis.enqueue=enqueue;
  `,
}
const preparedResource = {
  url: 'app://-/assets/prepared-queue.js',
  source: `
    async function enqueue(manager,thread,context,newId) {
      const prepared={id:newId(),text:context.input,context,
        responsesapiClientMetadata:{client_type:'desktop_app'},threadAccess:'local',createdAt:1};
      return await ((fn)=>fn(context))(async next=>manager.sendMessage({
        conversationId:thread,message:{...prepared,requiresExistingOwner:false,text:next.input,context:{...next}},
        acceptLocally:false,options:{}
      }));
    }
    globalThis.enqueue=enqueue;
  `,
}

function runtime(
  admit: boolean,
  bind?: (input: any) => Promise<unknown>,
  kind: 'queue' | 'steer' = 'queue',
  resource = queuedResource,
) {
  const source = [...resources(), resource]
  const world: Record<string, any> = {
    updateModel: async () => true,
    __cordisxNativeSubmitHook: async () =>
      admit ? { allow: true, queueAdmission: 'temporary-admission-123', queueKind: kind } : {
        allow: true,
      },
    ...(bind ? { __cordisxNativeQueueBind: bind } : {}),
  }
  for (const transform of analyzeNativeSubmissionTransforms(source).transforms) {
    runInNewContext(transform.transform(source.find(item => item.url === transform.url)!.source).source, world)
  }
  const send = vi.fn(async (request: any) => request)
  const submit = () =>
    world.submit({
      clearStopTurnConfirmation: () => undefined,
      submitTarget: { type: 'local' },
      isResponseInProgress: true,
      conversationId: 'thread',
      options: { input: 'message', followUpSubmitAction: kind },
    })
  return { world, send, submit }
}

describe('native local queue carrier', () => {
  it('carries an object-valued native queued edit with the original text and queue ticket', async () => {
    const source = [...resources(), queuedResource]
    const submitHook = vi.fn(async () => ({
      allow: true,
      queueAdmission: 'temporary-admission-123',
      queueKind: 'queue',
    }))
    const bind = vi.fn(async () => 'issued-queue-ticket-123456')
    const world: Record<string, any> = {
      updateModel: async () => true,
      __cordisxNativeSubmitHook: submitHook,
      __cordisxNativeQueueBind: bind,
    }
    for (const transform of analyzeNativeSubmissionTransforms(source).transforms) {
      runInNewContext(transform.transform(source.find(item => item.url === transform.url)!.source).source, world)
    }
    const edit = { multiUserMessageSender: null }
    const context = await world.submit({
      clearStopTurnConfirmation: () => undefined,
      composerController: { getText: () => 'synthetic edit' },
      submitTarget: { type: 'local' },
      isResponseInProgress: false,
      conversationId: 'thread',
      followUp: { type: 'local', localConversationId: 'thread' },
      defaultFollowUpSubmitAction: 'steer',
      editingQueuedMessagePosition: edit,
      options: { input: 'synthetic edit' },
    })
    expect(submitHook).toHaveBeenCalledWith(expect.objectContaining({ edit, queueText: 'synthetic edit' }))
    const send = vi.fn(async (request: any) => request)
    const result = await world.enqueue({ sendMessage: send }, 'thread', context, () => 'synthetic-row')
    expect(result.message.text).toBe('synthetic edit')
    expect(result.message.responsesapiClientMetadata['cordisx.queue_intent']).toBe('issued-queue-ticket-123456')
    expect(send).toHaveBeenCalledOnce()
    expect(bind).toHaveBeenCalledOnce()
  })

  it('binds both distinct carrier forms in one resource without modifying unrelated sends', async () => {
    const combined = {
      url: 'app://-/assets/two-carriers.js',
      source: queuedResource.source.replaceAll('enqueue', 'enqueueLegacy')
        + preparedResource.source.replaceAll('enqueue', 'enqueuePrepared'),
    }
    const bind = vi.fn(async () => 'issued-steer-ticket-123456')
    const run = runtime(true, bind, 'steer', combined)
    for (const [name, id] of [['enqueueLegacy', 'row-one'], ['enqueuePrepared', 'row-two']] as const) {
      const context = await run.submit()
      const result = await run.world[name]({ sendMessage: run.send }, 'thread', context, () => id)
      expect(result.message.responsesapiClientMetadata['cordisx.queue_intent']).toBe('issued-steer-ticket-123456')
      expect(result.message.context).not.toHaveProperty('__cordisxQueueAdmission')
    }
    expect(bind.mock.calls.map(([request]) => request.queueId)).toEqual(['row-one', 'row-two'])
    const context = { input: 'unmarked' }
    await run.world.enqueuePrepared({ sendMessage: run.send }, 'thread', context, () => 'ordinary-row')
    expect(bind).toHaveBeenCalledTimes(2)
    expect(run.send.mock.calls.at(-1)![0].message.context).not.toHaveProperty('__cordisxQueueAdmission')
    for (const name of ['enqueueLegacy', 'enqueuePrepared']) {
      const rejected = runtime(true, async () => undefined, 'steer', combined)
      const unbound = await rejected.submit()
      unbound.fileAttachments = [{ path: '/synthetic.png' }]
      await expect(rejected.world[name]({ sendMessage: rejected.send }, 'thread', unbound, () => 'image-row'))
        .rejects.toThrow('Queue admission rejected')
      expect(rejected.send).not.toHaveBeenCalled()
    }
  })

  it('does not enable a carrier when either form is duplicated or callbacks are nested', () => {
    for (
      const source of [
        queuedResource.source + queuedResource.source.replaceAll('enqueue', 'enqueueSecond'),
        preparedResource.source + preparedResource.source.replaceAll('enqueue', 'enqueueSecond'),
        queuedResource.source + preparedResource.source.replaceAll('enqueue', 'enqueuePrepared')
        + preparedResource.source.replaceAll('enqueue', 'enqueueSecond'),
        `async function outer(manager, thread, context) {
          return await ((fn) => fn(context))(async next => manager.sendMessage({
            conversationId: thread, acceptLocally: false, options: {}, message: {
              ...next, requiresExistingOwner: false, id: 'row', text: next.input, context: next,
              responsesapiClientMetadata: {}, threadAccess: 'local', createdAt: 1
            }
          }));
        }`,
        `async function outer(manager, thread, context) {
        return await ((fn) => fn(context))(async next => {
          const inner = async value => manager.sendMessage({
            conversationId: thread,
            message: {...value, requiresExistingOwner: false, text: value.input, context: value},
            acceptLocally: false, options: {}
          });
          return manager.sendMessage({conversationId: thread, message: {
            id: 'row', text: next.input, context: next, responsesapiClientMetadata: {},
            threadAccess: 'local', createdAt: 1
          }});
        });
      }`,
      ]
    ) {
      const resource = { url: 'app://-/assets/ambiguous-queue.js', source }
      const sources = [...resources(), resource]
      const transforms = analyzeNativeSubmissionTransforms(sources).transforms
      const transform = transforms.find(item => item.url === resource.url)
      expect(transform?.transform(resource.source).source ?? '').not.toContain('__cordisxNativeQueueCarrierReady=true')
    }
  })

  it('separates two recognized carriers only when their native module factories differ', () => {
    const legacy = queuedResource.source.replaceAll('enqueue', 'enqueueLegacy')
    const prepared = preparedResource.source.replaceAll('enqueue', 'enqueuePrepared')
    const analyze = (source: string) => {
      const resource = { url: 'app://-/assets/native-factories.js', source }
      const result = analyzeNativeSubmissionTransforms([...resources(), resource])
      const transform = result.transforms.find(item => item.url === resource.url)
      return transform?.transform(source).source ?? ''
    }
    const different = `export const __webpack_modules__={1:function(a,b,c){${legacy}},2:function(a,b,c){${prepared}}}`
    expect(analyze(different)).toContain('__cordisxNativeQueueCarrierReady=true')
    const same = `export const __webpack_modules__={1:function(a,b,c){${legacy}${prepared}}}`
    expect(analyze(same)).not.toContain('__cordisxNativeQueueCarrierReady=true')
  })

  it('observes the structurally matched retry button without affecting the native click', () => {
    const resource = {
      url: 'app://-/assets/queue-retry-button.js',
      source: `
        globalThis.button = function(props) {
          const {messageId,onSendNowMessage,isSendNowDisabled,canSendNow}=props;
          return {onClick:(event)=>{event.stopPropagation(),onSendNowMessage(messageId)}};
        };
      `,
    }
    const sources = [...resources(), resource]
    const observation = vi.fn()
    const action = vi.fn()
    const stop = vi.fn()
    const world: Record<string, any> = { updateModel: async () => true, __cordisxNativeQueueRetryButton: observation }
    for (const transform of analyzeNativeSubmissionTransforms(sources).transforms) {
      runInNewContext(transform.transform(sources.find(item => item.url === transform.url)!.source).source, world)
    }
    const click = world.button({ messageId: 'row', onSendNowMessage: action }).onClick
    click({ isTrusted: true, stopPropagation: stop })
    expect(observation).toHaveBeenCalledWith(true)
    expect(stop).toHaveBeenCalledOnce()
    expect(action).toHaveBeenCalledWith('row')
    observation.mockImplementation(() => {
      throw new Error('diagnostics failed')
    })
    click({ isTrusted: false, stopPropagation: stop })
    expect(action).toHaveBeenCalledTimes(2)
    const unrelated = { ...resource, source: resource.source.replace('canSendNow', 'unrelatedControl') }
    const transform = analyzeNativeSubmissionTransforms([...resources(), unrelated]).transforms.find(item =>
      item.url === unrelated.url
    )
    expect(transform).toBeUndefined()
  })

  it('observes the native action guard without changing a missing or present row', async () => {
    const resource = {
      url: 'app://-/assets/queue-observed-action.js',
      source: `
        globalThis.action={actions:{start:async(input)=>{
          const row=lookup(input.messageId);
          null!=thread && null!=row && await (async(
            {conversationId:thread,scope,executionHostId,submission},manager,row
          )=>manager.sendQueuedMessageNow(thread,row.id,{},async(request,mode)=>{
            const context=request.message.context;
            return queued({...request,message:{...request.message,context}},mode)
          },async()=>{}))(input,manager,row);
        }}};
        globalThis.queued=(value,kind)=>({value,kind});
      `,
    }
    const sources = [...resources(), resource]
    const observe = vi.fn()
    const manager = { sendQueuedMessageNow: vi.fn(async () => undefined) }
    const world: Record<string, any> = {
      updateModel: async () => true,
      thread: 'thread',
      lookup: () => undefined,
      manager,
      __cordisxNativeQueueRetryAction: observe,
    }
    for (const transform of analyzeNativeSubmissionTransforms(sources).transforms) {
      runInNewContext(transform.transform(sources.find(item => item.url === transform.url)!.source).source, world)
    }
    await world.action.actions.start({ conversationId: 'thread', messageId: 'row' })
    expect(observe).toHaveBeenCalledWith('thread', true, false)
    expect(manager.sendQueuedMessageNow).not.toHaveBeenCalled()
    world.lookup = () => ({ id: 'row' })
    world.thread = null
    await world.action.actions.start({ conversationId: 'thread', messageId: 'row' })
    expect(observe).toHaveBeenLastCalledWith('thread', false, true)
    expect(manager.sendQueuedMessageNow).not.toHaveBeenCalled()
    world.thread = 'thread'
    observe.mockImplementation(() => {
      throw new Error('diagnostics unavailable')
    })
    await world.action.actions.start({ conversationId: 'thread', messageId: 'row' })
    expect(manager.sendQueuedMessageNow).toHaveBeenCalledOnce()
  })

  it.each([false, true])('binds an unmarked Send now to its owning row (shadowed names: %s)', async shadowed => {
    const conversation = shadowed ? 'request' : 'thread'
    const row = shadowed ? 'mode' : 'row'
    const resource = {
      url: 'app://-/assets/queue-action.js',
      source: `
        globalThis.action={actions:{start:async({conversationId:${conversation},scope,executionHostId,submission},manager,${row})=>
          manager.sendQueuedMessageNow(${conversation},${row}.id,{},async(request,mode)=>{
            const context=request.message.context;
            return queued({...request,message:{...request.message,context}},mode)
          },async()=>{})}};
        globalThis.queued=(value,kind)=>({value,kind});
      `,
    }
    const sources = [...resources(), resource]
    const retry = vi.fn(async request => ({ ...request, retried: true }))
    const release = vi.fn()
    const acquire = vi.fn(() => release)
    const promote = vi.fn(async request => ({ ...request, promoted: true }))
    const world: Record<string, any> = {
      updateModel: async () => true,
      __cordisxNativeQueueRetry: retry,
      __cordisxNativeQueueRetryAcquire: acquire,
      __cordisxNativeQueuePromote: promote,
    }
    for (const transform of analyzeNativeSubmissionTransforms(sources).transforms) {
      runInNewContext(transform.transform(sources.find(item => item.url === transform.url)!.source).source, world)
    }
    const request = { conversationId: 'thread', message: { id: 'row', context: {} } }
    const manager = {
      sendQueuedMessageNow: async (_thread: unknown, _row: unknown, _options: unknown, cb: any) => cb(request, 'start'),
    }
    expect((await world.action.actions.start({ conversationId: 'thread' }, manager, { id: 'row' })).value.retried)
      .toBe(true)
    expect(retry).toHaveBeenCalledWith(request, 'start', 'thread', 'row')
    expect(acquire).toHaveBeenCalledWith('thread', 'row')
    expect(release).toHaveBeenCalledOnce()
    // Marked row retried in actions.start forwards thread + row identity to __cordisxNativeQueuePromote for both modes:
    const marked = {
      conversationId: 'thread',
      message: { id: 'row', context: {}, responsesapiClientMetadata: { 'cordisx.queue_intent': 'old-ticket' } },
    }
    const markedManager = {
      sendQueuedMessageNow: async (_thread: unknown, _row: unknown, _options: unknown, cb: any) => cb(marked, 'start'),
    }
    expect(
      (await world.action.actions.start({ conversationId: 'thread' }, markedManager, { id: 'row' })).value.promoted,
    )
      .toBe(true)
    expect(promote).toHaveBeenCalledWith(marked, 'start', 'thread', 'row')
    expect(release).toHaveBeenCalledTimes(2)
    retry.mockRejectedValueOnce(new Error('denied'))
    await expect(world.action.actions.start({ conversationId: 'thread' }, manager, { id: 'row' })).rejects.toThrow(
      'denied',
    )
    expect(release).toHaveBeenCalledTimes(3)
    const unrelated = { ...resource, source: resource.source.replace('executionHostId', 'unrelatedField') }
    const unrelatedSources = [...resources(), unrelated]
    const transformed = analyzeNativeSubmissionTransforms(unrelatedSources).transforms.find(item =>
      item.url === unrelated.url
    )
    expect(transformed?.transform(unrelated.source).source).not.toContain('__cordisxNativeQueueRetryAcquire')
    const ambiguous = { ...resource, source: resource.source + resource.source }
    const ambiguousSources = [...resources(), ambiguous]
    const duplicate = analyzeNativeSubmissionTransforms(ambiguousSources).transforms.find(item =>
      item.url === ambiguous.url
    )
    expect(duplicate).toBeUndefined()
  })

  it('reauthorizes a queued row only when the native Send now action chooses steer', async () => {
    const resource = {
      url: 'app://-/assets/queue-send-now.js',
      source: `
        globalThis.sendNow=async(manager,request,mode)=>manager.sendQueuedMessageNow('thread','row',{},
          async(value,kind)=>{const context=value.message.context;return queued({...value,message:{...value.message,context}},kind)},
          async()=>{});
        globalThis.queued=(value,kind)=>({value,kind});
      `,
    }
    const sources = [...resources(), resource]
    const promote = vi.fn(async request => ({ ...request, promoted: true }))
    const world: Record<string, any> = { updateModel: async () => true, __cordisxNativeQueuePromote: promote }
    for (const transform of analyzeNativeSubmissionTransforms(sources).transforms) {
      runInNewContext(transform.transform(sources.find(item => item.url === transform.url)!.source).source, world)
    }
    const manager = {
      sendQueuedMessageNow: async (_t: unknown, _id: unknown, _opts: unknown, prepare: any) =>
        prepare({
          queueModeOverride: 'send-now',
          message: {
            context: {},
            responsesapiClientMetadata: {
              'cordisx.queue_intent': 'old-ticket',
            },
          },
        }, 'steer'),
    }
    expect((await world.sendNow(manager, {}, 'steer')).value.promoted).toBe(true)
    expect(promote).toHaveBeenCalledOnce()
    const starting = {
      sendQueuedMessageNow: async (_t: unknown, _id: unknown, _opts: unknown, prepare: any) =>
        prepare(
          { message: { context: {}, responsesapiClientMetadata: { 'cordisx.queue_intent': 'old-ticket' } } },
          'start',
        ),
    }
    expect((await world.sendNow(starting, {}, 'start')).value.promoted).toBeUndefined()
    expect(promote).toHaveBeenCalledOnce()
  })
  it('binds the final native queue identity before passing a forced-local row to its owner', async () => {
    const bind = vi.fn(async () => 'issued-queue-ticket-123456')
    const run = runtime(true, bind)
    const context = await run.submit()
    expect(context.__cordisxQueueAdmission).toBe('temporary-admission-123')
    const request = await run.world.enqueue({ sendMessage: run.send }, 'thread', context, () => 'actual-row-id')
    expect(bind).toHaveBeenCalledOnce()
    expect(bind.mock.calls[0]![0]).toMatchObject({
      threadId: 'thread',
      queueId: 'actual-row-id',
      text: 'message',
      admission: 'temporary-admission-123',
    })
    expect(request.message).toMatchObject({
      id: 'actual-row-id',
      context: { requiresLocalPreparation: true },
      responsesapiClientMetadata: {
        client_type: 'desktop_app',
        'cordisx.queue_intent': 'issued-queue-ticket-123456',
      },
    })
    expect(request.message.context).not.toHaveProperty('__cordisxQueueAdmission')
    expect(run.send).toHaveBeenCalledOnce()
  })

  it('leaves ordinary sends untouched and prevents an unbound queue from reaching the native owner', async () => {
    const ordinary = runtime(false)
    const context = await ordinary.submit()
    await ordinary.world.enqueue({ sendMessage: ordinary.send }, 'thread', context, () => 'ordinary-row')
    expect(ordinary.send).toHaveBeenCalledOnce()
    expect(ordinary.send.mock.calls[0]![0].message.context).not.toHaveProperty('requiresLocalPreparation')

    const invalid = runtime(true, async () => undefined)
    const queued = await invalid.submit()
    await expect(invalid.world.enqueue({ sendMessage: invalid.send }, 'thread', queued, () => 'row'))
      .rejects.toThrow('Queue admission rejected')
    expect(invalid.send).not.toHaveBeenCalled()
  })

  it('does not start a remote queue when the carrier is unavailable', async () => {
    const run = runtime(true, async () => 'issued-queue-ticket-123456')
    run.world.__cordisxNativeQueueCarrierReady = false
    expect(await run.submit()).toBeUndefined()
  })

  it('carries an immediate follow-up without forcing it into the local queue', async () => {
    const bind = vi.fn(async () => 'issued-steer-ticket-123456')
    const run = runtime(true, bind, 'steer')
    const context = await run.submit()
    const request = await run.world.enqueue({ sendMessage: run.send }, 'thread', context, () => 'steer-row-id')
    expect(bind).toHaveBeenCalledOnce()
    expect(request.message.context).not.toHaveProperty('requiresLocalPreparation')
    expect(request.message.context).not.toHaveProperty('__cordisxQueueKind')
    expect(request.message.responsesapiClientMetadata['cordisx.queue_intent']).toBe('issued-steer-ticket-123456')
  })

  it('binds an immediate follow-up when Desktop spreads a prepared message into its coordinator', async () => {
    const bind = vi.fn(async () => 'issued-steer-ticket-123456')
    const run = runtime(true, bind, 'steer', preparedResource)
    const context = await run.submit()
    const request = await run.world.enqueue({ sendMessage: run.send }, 'thread', context, () => 'prepared-row-id')
    expect(bind).toHaveBeenCalledOnce()
    expect(bind.mock.calls[0]![0]).toMatchObject({ threadId: 'thread', queueId: 'prepared-row-id', text: 'message' })
    expect(request.message.context).not.toHaveProperty('__cordisxQueueAdmission')
    expect(request.message.context).not.toHaveProperty('requiresLocalPreparation')
    expect(request.message.responsesapiClientMetadata['cordisx.queue_intent']).toBe('issued-steer-ticket-123456')
  })

  it('binds Desktop 26.1209+ markdown-serialized prompt across submit-guard, queue-bind, and wire steer', async () => {
    const desktopMarkdownQueueResource = {
      url: 'app://-/assets/prepared-markdown-queue.js',
      source: `
        async function enqueue(manager,thread,context,displayText,newId) {
          const prepared={id:newId(),text:displayText,context,
            responsesapiClientMetadata:{source:'codex',client_type:'desktop_app'},threadAccess:'local',createdAt:1};
          return await ((fn)=>fn(context))(async next=>manager.sendMessage({
            conversationId:thread,message:{...prepared,requiresExistingOwner:false,text:prepared.text,context:{...next}},
            acceptLocally:false,options:{}
          }));
        }
        globalThis.enqueue=enqueue;
      `,
    }
    const source = [...resources(), desktopMarkdownQueueResource]
    const plainDisplay = 'check [Aiden] fix_queue_admit `code`'
    const wireMarkdown = 'check \\[Aiden\\] fix\\_queue\\_admit `code`'
    const doc = { type: 'doc' }
    const metadata = { source: 'codex', client_type: 'desktop_app' }
    const submitHook = vi.fn(async () => ({
      allow: true,
      queueAdmission: 'temporary-admission-123',
      queueKind: 'steer',
    }))
    const ticket = 'a'.repeat(43)
    const bind = vi.fn(async (input: any) => {
      const bound = await prepareNativeQueueBinding(input)
      expect(bound).toBeDefined()
      return ticket
    })
    const world: Record<string, any> = {
      updateModel: async () => true,
      __cordisxNativeSubmitHook: submitHook,
      __cordisxNativeQueueBind: bind,
    }
    for (const transform of analyzeNativeSubmissionTransforms(source).transforms) {
      runInNewContext(transform.transform(source.find(item => item.url === transform.url)!.source).source, world)
    }
    const getText = vi.fn((document?: unknown, opts?: { preserveLiteralMarkdown?: boolean; format?: string }) =>
      document === doc && opts?.preserveLiteralMarkdown === true && opts?.format === 'markdown'
        ? wireMarkdown
        : plainDisplay
    )
    const context = await world.submit({
      clearStopTurnConfirmation: () => undefined,
      composerController: {
        persistedTextFormat: 'markdown',
        dictation: { document: doc },
        getText,
      },
      submitTarget: { type: 'local' },
      isResponseInProgress: true,
      conversationId: 'thread',
      followUp: { type: 'local', localConversationId: 'thread' },
      defaultFollowUpSubmitAction: 'steer',
      options: { input: wireMarkdown, followUpSubmitAction: 'steer' },
    })
    expect(submitHook).toHaveBeenCalledWith(expect.objectContaining({ queueText: wireMarkdown }))
    expect(getText).toHaveBeenCalledWith(doc, { preserveLiteralMarkdown: true, format: 'markdown' })

    const steerContext = {
      prompt: wireMarkdown,
      __cordisxQueueAdmission: context.__cordisxQueueAdmission,
      __cordisxQueueKind: context.__cordisxQueueKind,
      turnTrigger: 'composer',
      inSpace: false,
      usedDictation: false,
    }
    const send = vi.fn(async (request: any) => request)
    const result = await world.enqueue(
      { sendMessage: send },
      'thread',
      steerContext,
      plainDisplay,
      () => 'markdown-steer-row',
    )
    expect(result.message.text).toBe(plainDisplay)
    expect(result.message.context.prompt).toBe(wireMarkdown)
    expect(result.message.responsesapiClientMetadata['cordisx.queue_intent']).toBe(ticket)
    expect(bind).toHaveBeenCalledWith(expect.objectContaining({ text: wireMarkdown }))

    const stage1TextDigest = await nativeQueueTextDigest(submitHook.mock.calls[0]![0].queueText)
    const stage1PayloadDigest = await nativeQueuePayloadDigest(
      submitHook.mock.calls[0]![0].queueText,
      { prompt: submitHook.mock.calls[0]![0].queueText },
      metadata,
    )
    const stage2Binding = await prepareNativeQueueBinding(bind.mock.calls[0]![0])
    const stage3Wire = inspectNativeQueueWire({
      id: 1,
      method: 'turn/steer',
      params: {
        threadId: 'thread',
        clientUserMessageId: 'markdown-steer-row',
        expectedTurnId: 'turn-1',
        input: [{ type: 'text', text: wireMarkdown, text_elements: [] }],
        responsesapiClientMetadata: { ...metadata, 'cordisx.queue_intent': ticket },
      },
    })
    expect(stage2Binding?.textDigest).toBe(stage1TextDigest)
    expect(stage2Binding?.payloadDigest).toBe(stage1PayloadDigest)
    expect(stage3Wire.payloadDigest).toBe(stage2Binding?.payloadDigest)
    expect(stage3Wire.contextDigest).toBe(stage2Binding?.contextDigest)

    // Direct response annotations still bind row.text when context.prompt is empty.
    bind.mockClear()
    const directContext = {
      prompt: '',
      __cordisxQueueAdmission: 'temporary-admission-123',
      __cordisxQueueKind: 'steer',
      turnTrigger: 'response_text_annotation',
      preserveComposerDraft: true,
    }
    bind.mockResolvedValueOnce(ticket)
    await world.enqueue({ sendMessage: send }, 'thread', directContext, 'my comment', () => 'direct-row')
    expect(bind).toHaveBeenCalledWith(expect.objectContaining({ text: 'my comment' }))

    // Plain-text mode continues calling composerController.getText() with no arguments.
    const plainGetText = vi.fn(() => 'plain text')
    await world.submit({
      clearStopTurnConfirmation: () => undefined,
      composerController: { persistedTextFormat: 'plain', dictation: { document: doc }, getText: plainGetText },
      submitTarget: { type: 'local' },
      isResponseInProgress: true,
      conversationId: 'thread',
      followUp: { type: 'local', localConversationId: 'thread' },
      defaultFollowUpSubmitAction: 'steer',
      options: { input: 'plain text', followUpSubmitAction: 'steer' },
    })
    expect(plainGetText).toHaveBeenCalledWith()
  })
})
