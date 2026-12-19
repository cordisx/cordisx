import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'
import { bundle } from '../packages/codex-adapter/src/index.js'
import { resources } from './fixtures/native-submission-structure.js'
import {
  interruptedResumeCarrier,
  interruptedResumeRpcDispatch,
  interruptedResumeSubmission,
} from '../packages/codex-adapter/src/native-interrupted-resume-structure.js'
import {
  applySourceEdits,
  parseNativeSource,
  type SourceEdit,
  type SyntaxNode,
  visitSyntax,
} from '../packages/codex-adapter/src/native-source-structure.js'

const callback =
  "globalThis.resume=()=>{const thread='thread';return thread!=null&&ready(thread)&&nativeResume(scope,scope.get(hostKey,thread),thread,{collaborationMode:mode,turnTrigger:'resume_interrupted_task'}).catch(error=>failure(error)).finally(()=>cleanup())};"
const carrier =
  'globalThis.empty=async function({conversationId,manager,options,resumeConversation,startTurn}){await resumeConversation();if(manager.busy)return;return await startTurn({context:{writingBlockContextPrepared:options.writingBlockContextPrepared},request:{threadId:conversationId,turnTrigger:options.turnTrigger,collaborationMode:options.collaborationMode,input:options.continuationInput??[],additionalContext:options.additionalContext}});};'
const rpc = `globalThis.rpc=async function(scope,host,thread,options){
  const manager=scope.manager;
  const follow=await manager.getFollowUpContext(thread,!0);
  return await manager.startEmptyTurn(thread,{...options,writingBlockContextPrepared:follow!=null,
    additionalContext:{...options.additionalContext,writingBlocks:follow?.writingBlocks}});
};`

function transform(source: string) {
  const ast = parseNativeSource(source)
  const edits: SourceEdit[] = []
  const functions: SyntaxNode[] = []
  visitSyntax(ast, node => {
    if (/^(FunctionExpression|FunctionDeclaration|ArrowFunctionExpression)$/u.test(node.type)) functions.push(node)
  })
  const plan = {
    ast,
    functions,
    capabilities: [] as string[],
    text: (node: SyntaxNode) => source.slice(node.start, node.end),
    replace: (node: SyntaxNode, text: string) => edits.push({ start: node.start, end: node.end, text }),
    claimCapability: vi.fn(),
    nodes(root: SyntaxNode, predicate: (node: SyntaxNode, parents: readonly SyntaxNode[]) => boolean) {
      const result: SyntaxNode[] = []
      visitSyntax(root, (node, parents) => {
        if (predicate(node, parents)) result.push(node)
      })
      return result
    },
  }
  interruptedResumeSubmission(plan)
  interruptedResumeCarrier(plan)
  interruptedResumeRpcDispatch(plan)
  return { source: applySourceEdits(source, edits), capabilities: plan.capabilities }
}

function setup(hook?: (thread: string, host: string) => Promise<unknown>, ready = true) {
  const send = vi.fn(async (...args: unknown[]) => args)
  const cleanup = vi.fn()
  const failure = vi.fn()
  const world: any = {
    scope: { get: () => 'local' },
    hostKey: {},
    ready: () => true,
    mode: { mode: 'default' },
    nativeResume: send,
    cleanup,
    failure,
    __cordisxNativeResumeInterrupted: hook,
    __cordisxNativeInterruptedResumeCarrierReady: ready,
  }
  runInNewContext(transform(callback).source, world)
  return { world, send, cleanup, failure }
}

it('authorizes the explicit resume once and preserves native catch/finally', async () => {
  const hook = vi.fn(async () => ({ allow: true, operationToken: 'exact-operation-token', serviceTier: 'priority' }))
  const h = setup(hook)
  await h.world.resume()
  expect(hook).toHaveBeenCalledExactlyOnceWith('thread', 'local')
  expect(h.send).toHaveBeenCalledOnce()
  expect(h.send.mock.calls[0]![3]).toMatchObject({
    collaborationMode: { mode: 'default' },
    turnTrigger: 'resume_interrupted_task',
    __cordisxOperationToken: 'exact-operation-token',
    __cordisxServiceTier: 'priority',
  })
  expect(h.cleanup).toHaveBeenCalledOnce()
  expect(h.failure).not.toHaveBeenCalled()
})

it('preserves native providers and absent helper without manufacturing a token', async () => {
  const absent = setup()
  await absent.world.resume()
  expect(absent.send).toHaveBeenCalledOnce()
  const native = setup(async () => ({ allow: true }))
  await native.world.resume()
  expect(native.send.mock.calls[0]![3]).not.toHaveProperty('__cordisxOperationToken')
})

it('keeps a native sequence-expression callee as one argument without shifting scope, host or thread', async () => {
  const hook = vi.fn(async () => ({ allow: true, operationToken: 'exact-operation-token' }))
  const h = setup(hook)
  const receiver = {
    R9: vi.fn(async function(this: unknown, ...args: unknown[]) {
      expect(this).toBeUndefined()
      return args
    }),
  }
  h.world.hy = receiver
  const source = callback.replace('nativeResume(', '(0,hy.R9)(')
  const transformed = transform(source)
  expect(transformed.capabilities).toEqual(['interrupted-resume-submission'])
  runInNewContext(transformed.source, h.world)
  await h.world.resume()
  expect(hook).toHaveBeenCalledExactlyOnceWith('thread', 'local')
  expect(receiver.R9).toHaveBeenCalledExactlyOnceWith(
    h.world.scope,
    'local',
    'thread',
    expect.objectContaining({
      collaborationMode: h.world.mode,
      turnTrigger: 'resume_interrupted_task',
      __cordisxOperationToken: 'exact-operation-token',
    }),
  )
  expect(h.failure).not.toHaveBeenCalled()
  expect(h.cleanup).toHaveBeenCalledOnce()
})

it.each([
  { allow: false },
  { allow: true, operationToken: 'short' },
  { allow: true, operationToken: 'valid-but-newline\n-token' },
  { allow: true, continuation: {} },
  { allow: true, queueAdmission: 'queue-token' },
  { allow: true, serviceTier: 'other' },
])('rejects invalid admission without native send: %j', async decision => {
  const h = setup(async () => decision)
  await h.world.resume()
  expect(h.send).not.toHaveBeenCalled()
  expect(h.failure).toHaveBeenCalledOnce()
  expect(h.cleanup).toHaveBeenCalledOnce()
})

it('fails open to native resume without throwing when the final carrier is unavailable', async () => {
  const hook = vi.fn(async () => ({ allow: true }))
  const h = setup(hook, false)
  await h.world.resume()
  expect(hook).not.toHaveBeenCalled()
  expect(h.send).toHaveBeenCalledOnce()
  expect(h.failure).not.toHaveBeenCalled()
  expect(h.cleanup).toHaveBeenCalledOnce()
})

it('does not authorize automatic empty-turn recovery or unaudited callback shapes', () => {
  for (
    const source of [
      "manager.startEmptyTurn(thread,{continuationInput:[],turnTrigger:'resume_interrupted_task'});",
      "manager.startEmptyTurn(thread,{turnTrigger:'app_update_resume'});",
      callback.replace('.finally(()=>cleanup())', ''),
      callback.replace("turnTrigger:'resume_interrupted_task'", "turnTrigger:'app_update_resume'"),
      callback.replace('collaborationMode:mode,', ''),
    ]
  ) expect(transform(source).capabilities).toEqual([])
})

it('carries the grant through the actual empty-turn owner after native checks', async () => {
  const transformed = transform(carrier)
  expect(transformed.capabilities).toEqual(['interrupted-resume-carrier'])
  const world: any = {}
  runInNewContext(transformed.source, world)
  const resume = vi.fn(async () => {})
  const start = vi.fn(async (operation: unknown) => operation)
  const input = {
    conversationId: 'thread',
    manager: { busy: false },
    resumeConversation: resume,
    startTurn: start,
    options: {
      turnTrigger: 'resume_interrupted_task',
      collaborationMode: { mode: 'default' },
      __cordisxOperationToken: 'exact-operation-token',
      __cordisxServiceTier: 'priority',
      additionalContext: 'native context',
      writingBlockContextPrepared: true,
    },
  }
  const operation = await world.empty(input)
  expect(resume).toHaveBeenCalledOnce()
  expect(start).toHaveBeenCalledOnce()
  expect(operation).toMatchObject({
    context: { writingBlockContextPrepared: true, __cordisxServiceTier: 'priority' },
    request: {
      threadId: 'thread',
      input: [],
      additionalContext: 'native context',
      config: { 'cordisx.operation_token': 'exact-operation-token' },
    },
  })
  start.mockClear()
  await world.empty({ ...input, manager: { busy: true } })
  expect(start).not.toHaveBeenCalled()
  await expect(world.empty({ ...input, options: { ...input.options, turnTrigger: 'app_update_resume' } }))
    .rejects.toThrow('token invalid')
  expect(start).not.toHaveBeenCalled()
})

it('publishes discovery hints and pairs the user callback with its carrier in production analysis', async () => {
  expect(bundle.resourceHints).toContainEqual(['resume_interrupted_task', 'collaborationMode', 'turnTrigger'])
  expect(bundle.resourceHints).toContainEqual(['startEmptyTurn', 'continuationInput', 'writingBlockContextPrepared'])
  const user = { url: 'app://-/assets/resume-user.js', source: callback }
  const empty = { url: 'app://-/assets/resume-carrier.js', source: rpc }
  const scripts = [...resources(), user, empty]
  const module = bundle.modules.find(module => module.id === 'submission')!
  const result = module.analyze({ appVersion: 'future', buildNumber: 'future', resources: scripts, transforms: [] })
  const userTransform = result.transforms.find(transform => transform.url === user.url)!
  const carrierTransform = result.transforms.find(transform => transform.url === empty.url)!
  const hook = vi.fn(async () => ({ allow: true, operationToken: 'exact-operation-token' }))
  const h = setup(hook)
  h.world.__cordisxNativeInterruptedResumeCarrierReady = undefined
  runInNewContext(userTransform.transform(user.source).source, h.world)
  await h.world.resume()
  expect(hook).not.toHaveBeenCalled()
  runInNewContext(carrierTransform.transform(empty.source).source, h.world)
  expect(h.world.__cordisxNativeInterruptedResumeCarrierReady).toBe(true)
  await h.world.resume()
  expect(hook).toHaveBeenCalledOnce()
  expect(userTransform.transform(user.source).fenceExpression).toContain(
    'delete globalThis.__cordisxNativeInterruptedResumeCarrierReady',
  )
})

it('retains the granted marker when native normalization assigns metadata after the request initializer', async () => {
  const scripts = resources()
  scripts[1]!.source = scripts[1]!.source.replace(
    'return {request,params};',
    "request.responsesapiClientMetadata={source:'desktop_app',workspace_kind:'project',...operation.request.responsesapiClientMetadata};return {request,params};",
  )
  const module = bundle.modules.find(module => module.id === 'submission')!
  const result = module.analyze({ appVersion: 'future', buildNumber: 'future', resources: scripts, transforms: [] })
  const world: any = {}
  const transform = result.transforms.find(transform => transform.url === scripts[1]!.url)!
  runInNewContext(transform.transform(scripts[1]!.source).source, world)
  const request = {
    input: [],
    config: { 'cordisx.operation_token': 'exact-operation-token' },
    responsesapiClientMetadata: { safe: 'kept' },
  }
  const normalized = await world.normalize({}, 'thread', { request, context: {} })
  expect(normalized.request.responsesapiClientMetadata).toEqual({
    source: 'desktop_app',
    workspace_kind: 'project',
    safe: 'kept',
    'cordisx.operation_token': 'exact-operation-token',
  })
  // The native main-process request builder strips config; metadata must survive it.

  const { config: _config, ...wire } = normalized.request
  expect(wire.responsesapiClientMetadata['cordisx.operation_token']).toBe('exact-operation-token')
  const native = await world.normalize({}, 'thread', { request: { input: [] }, context: {} })
  expect(native.request.responsesapiClientMetadata).toEqual({ source: 'desktop_app', workspace_kind: 'project' })
})

it('uses the native manager RPC startTurn only for a marked explicit resume after follow-up preparation', async () => {
  const transformed = transform(rpc)
  expect(transformed.capabilities).toEqual(['interrupted-resume-rpc-dispatch'])
  const manager = {
    getFollowUpContext: vi.fn(async () => ({ writingBlocks: ['native-block'] })),
    startTurn: vi.fn(async (_thread: string, operation: unknown) => operation),
    startEmptyTurn: vi.fn(async () => 'native-empty'),
  }
  const world: any = {}
  runInNewContext(transformed.source, world)
  const options = {
    turnTrigger: 'resume_interrupted_task',
    collaborationMode: { mode: 'default' },
    additionalContext: { native: 'kept' },
    __cordisxOperationToken: 'exact-operation-token',
    __cordisxServiceTier: 'priority',
  }
  const operation = await world.rpc({ manager }, 'local', 'thread', options)
  expect(manager.getFollowUpContext).toHaveBeenCalledExactlyOnceWith('thread', true)
  expect(manager.startTurn).toHaveBeenCalledOnce()
  expect(manager.startEmptyTurn).not.toHaveBeenCalled()
  expect(operation).toEqual({
    context: { writingBlockContextPrepared: true, __cordisxServiceTier: 'priority' },
    request: {
      threadId: 'thread',
      input: [],
      turnTrigger: 'resume_interrupted_task',
      collaborationMode: { mode: 'default' },
      additionalContext: { native: 'kept', writingBlocks: ['native-block'] },
      serviceTier: 'priority',
      config: { 'cordisx.operation_token': 'exact-operation-token' },
      responsesapiClientMetadata: { 'cordisx.operation_token': 'exact-operation-token' },
    },
  })
  expect(operation.request).not.toHaveProperty('approvalPolicy')
  expect(operation.request).not.toHaveProperty('permissions')
  expect(operation.request).not.toHaveProperty('sandboxPolicy')
  const { config: _config, ...mainProcessWire } = operation.request
  expect(mainProcessWire.responsesapiClientMetadata['cordisx.operation_token']).toBe('exact-operation-token')
  manager.startTurn.mockClear()
  await expect(world.rpc({ manager }, 'local', 'thread', { turnTrigger: 'app_update_resume' })).resolves.toBe(
    'native-empty',
  )
  expect(manager.startTurn).not.toHaveBeenCalled()
  expect(manager.startEmptyTurn).toHaveBeenCalledOnce()
  manager.startEmptyTurn.mockClear()
  for (
    const invalid of [{ ...options, __cordisxOperationToken: 'short' }, {
      ...options,
      turnTrigger: 'app_update_resume',
    }, { ...options, continuationInput: ['unexpected'] }]
  ) {
    await expect(world.rpc({ manager }, 'local', 'thread', invalid)).rejects.toThrow('RPC admission invalid')
  }
  await expect(world.rpc({ manager }, 'remote', 'thread', options)).rejects.toThrow('RPC admission invalid')
  expect(manager.startTurn).not.toHaveBeenCalled()
  expect(manager.startEmptyTurn).not.toHaveBeenCalled()
  manager.getFollowUpContext.mockRejectedValueOnce(new Error('native follow-up unavailable'))
  await expect(world.rpc({ manager }, 'local', 'thread', options)).rejects.toThrow('native follow-up unavailable')
  expect(manager.startTurn).not.toHaveBeenCalled()
  expect(manager.startEmptyTurn).not.toHaveBeenCalled()
})

const rpc261212 = `globalThis.rpc=async function(e,t,r,{onStarted:a,...s}){
  const n=e.manager;
  const c=await n.getFollowUpContext(r,!0);
  return await n.startEmptyTurn(r,{...s,writingBlockContextPrepared:null!=c,
    additionalContext:{...s.additionalContext,writingBlocks:c?.writingBlocks}},a);
};`

it('supports Codex 26.1212+ destructured {onStarted, ...rest} RPC dispatch and forwards onStarted on both branches', async () => {
  const transformed = transform(rpc261212)
  expect(transformed.capabilities).toEqual(['interrupted-resume-rpc-dispatch'])
  const manager = {
    getFollowUpContext: vi.fn(async () => ({ writingBlocks: ['native-block'] })),
    startTurn: vi.fn(async (_thread: string, operation: unknown) => ({ turn: { id: 'turn-42' }, operation })),
    startEmptyTurn: vi.fn(async () => 'native-empty'),
  }
  const world: any = {}
  runInNewContext(transformed.source, world)
  const vmDispose: symbol = runInNewContext("Symbol.dispose ?? Symbol.for('Symbol.dispose')", world)

  // Managed startTurn branch invokes onStarted(turn.id) and disposes returned Disposable
  const dispose = vi.fn()
  const onStarted = vi.fn(() => ({ [vmDispose]: dispose }))
  const options = {
    onStarted,
    turnTrigger: 'resume_interrupted_task',
    collaborationMode: { mode: 'default' },
    additionalContext: { native: 'kept' },
    __cordisxOperationToken: 'exact-operation-token',
    __cordisxServiceTier: 'priority',
  }
  const result = await world.rpc({ manager }, 'local', 'thread', options)
  expect(manager.startTurn).toHaveBeenCalledOnce()
  expect(manager.startEmptyTurn).not.toHaveBeenCalled()
  expect(onStarted).toHaveBeenCalledExactlyOnceWith('turn-42')
  expect(dispose).toHaveBeenCalledOnce()
  expect(result.operation).toMatchObject({
    context: { writingBlockContextPrepared: true, __cordisxServiceTier: 'priority' },
    request: {
      threadId: 'thread',
      input: [],
      turnTrigger: 'resume_interrupted_task',
      serviceTier: 'priority',
      config: { 'cordisx.operation_token': 'exact-operation-token' },
      responsesapiClientMetadata: { 'cordisx.operation_token': 'exact-operation-token' },
    },
  })

  // Throwing onStarted callback is swallowed like native startEmptyTurn
  const failingOnStarted = vi.fn(() => {
    throw new Error('observer error')
  })
  await expect(world.rpc({ manager }, 'local', 'thread', { ...options, onStarted: failingOnStarted }))
    .resolves.toMatchObject({ turn: { id: 'turn-42' } })
  expect(failingOnStarted).toHaveBeenCalledExactlyOnceWith('turn-42')

  // Missing turn.id does not invoke onStarted
  const skippedOnStarted = vi.fn()
  manager.startTurn.mockResolvedValueOnce({ turn: null, operation: null } as any)
  await world.rpc({ manager }, 'local', 'thread', { ...options, onStarted: skippedOnStarted })
  expect(skippedOnStarted).not.toHaveBeenCalled()

  // Native pass-through branch forwards all 3 args (thread, opts, onStarted)
  manager.startTurn.mockClear()
  const nativeOnStarted = vi.fn()
  await expect(
    world.rpc({ manager }, 'local', 'thread', { turnTrigger: 'app_update_resume', onStarted: nativeOnStarted }),
  ).resolves.toBe('native-empty')
  expect(manager.startTurn).not.toHaveBeenCalled()
  expect(manager.startEmptyTurn).toHaveBeenCalledExactlyOnceWith(
    'thread',
    expect.objectContaining({ turnTrigger: 'app_update_resume', writingBlockContextPrepared: true }),
    nativeOnStarted,
  )

  // Production analysis pairs 26.1212 RPC dispatch and sets __cordisxNativeInterruptedResumeCarrierReady
  const scripts = [...resources(), { url: 'app://-/assets/resume-261212.js', source: rpc261212 }]
  const module = bundle.modules.find(m => m.id === 'submission')!
  const analyzed = module.analyze({
    appVersion: '26.1212.41730',
    buildNumber: '42668',
    resources: scripts,
    transforms: [],
  })
  const rpcTransform = analyzed.transforms.find(t => t.url === 'app://-/assets/resume-261212.js')!
  const prodWorld: any = {}
  runInNewContext(rpcTransform.transform(rpc261212).source, prodWorld)
  expect(prodWorld.__cordisxNativeInterruptedResumeCarrierReady).toBe(true)
})

it('supports shorthand {onStarted, ...rest} and extra destructured options while rejecting missing rest spread', () => {
  const shorthand = `globalThis.rpc=async function(e,t,r,{onStarted,...s}){
    const n=e.manager;
    const c=await n.getFollowUpContext(r,!0);
    return await n.startEmptyTurn(r,{...s,writingBlockContextPrepared:null!=c,additionalContext:s.additionalContext},onStarted);
  };`
  expect(transform(shorthand).capabilities).toEqual(['interrupted-resume-rpc-dispatch'])
  expect(transform(rpc261212.replace('{onStarted:a,...s}', '{onStarted:a,extra:b,...s}')).capabilities).toEqual([
    'interrupted-resume-rpc-dispatch',
  ])

  for (
    const unaudited of [
      rpc261212.replace('{onStarted:a,...s}', '{onStarted:a}'),
      rpc261212.replace('},a);', '});'),
      rpc261212.replace('},a);', '},otherArg);'),
    ]
  ) {
    expect(transform(unaudited).capabilities).toEqual([])
  }
})
