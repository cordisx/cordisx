import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import { analyzeNativeSubmissionTransforms } from '../packages/codex-adapter/src/native-submission-structure.js'
import { resources } from './fixtures/native-submission-structure.js'

const token = 'synthetic-operation-token-33981'
const factory = (id: string, body: string) =>
  `export const __webpack_modules__={${JSON.stringify(id)}(module,exports,require){${body}}};`
const helper = `
function sendViaHelper(manager,request,options) {
  let transport,method,message,sendOptions;let deferred;
  return hasToolOutput(request.toolOutput)
    ? (transport=manager,method='turn/start',message=request,sendOptions=options,deferred=createDeferred(),
       Promise.race([transport.sendRequest(method,message,{...sendOptions,onOutcomeUnknown:()=>{}}),deferred.promise]))
    : manager.sendRequest('turn/start',request,options);
}
`
const wire =
  'let makeWire=()=>{let current=prepared.request;return normalizeWire(current,manager.requestClient.getAppServerVersion());};'

function fixture() {
  const source = resources()
  source[0]!.source = source[0]!.source.replace(
    'prompt:prompt,workspaceRoots:roots',
    'prompt:prompt,openingInput:openingInput,workspaceRoots:roots',
  ).replace(
    "return {configOverrides:{safe:'retained'},requiresThreadReferences:false,input:prompt,serviceTier:serviceTier};",
    "return {...(openingInput!=null?openingInput:buildInput(context,prompt)),turnTrigger:'composer',responsesapiClientMetadata:{native:true},configOverrides:{safe:'retained'},requiresThreadReferences:false,serviceTier:serviceTier};",
  )
  source[1]!.source = source[1]!.source.replace(
    'model:null,effort:null,multiAgentMode:null,serviceTier:null,cyberAccessProgram:undefined',
    '...(useCollaboration?{collaborationMode:null}:{model:null,effort:null}),multiAgentMode:null,serviceTier:null,cyberAccessProgram:undefined',
  ).replace(
    'async function dispatch(',
    helper + '\nasync function dispatch(',
  ).replace(
    'let wire=normalizeWire(prepared.request,manager.requestClient.getAppServerVersion());',
    wire + 'let options={trace:true};',
  ).replace("manager.sendRequest('turn/start',wire)", 'sendViaHelper(manager,makeWire(),options)')
  return source.map((resource, index) => ({
    ...resource,
    source: factory(index === 0 ? 'composer' : 'requests', resource.source),
  }))
}

function runtime(source = fixture()) {
  const calls: unknown[] = []
  const world: Record<string, any> = {
    updateModel: vi.fn(),
    __cordisxNativeSubmissionActivate: vi.fn(),
    __cordisxNativeSubmitHook: vi.fn(async () => ({ allow: true, operationToken: token })),
    __cordisxNativeQueueCarrierReady: true,
    __cordisxNativeQueueBind: vi.fn(),
    buildInput: (_context: unknown, prompt: unknown) => ({ input: prompt }),
    useCollaboration: false,
    hasToolOutput: (value: unknown) => Boolean(value),
    createDeferred: () => ({ promise: new Promise(() => {}) }),
    normalizeWire: (request: any) => ({
      input: request.input,
      toolOutput: request.toolOutput,
      config: { native: true },
    }),
    createNativeThread: async () => ({ conversationResponse: { model: 'fixture-model' } }),
  }
  for (const transform of analyzeNativeSubmissionTransforms(source).transforms) {
    const input = source.find(resource => resource.url === transform.url)!
    const generated = transform.transform(input.source).source.replace(
      'export const __webpack_modules__=',
      'globalThis.__nativeModules=',
    )
    runInNewContext(
      `${generated}\nObject.values(globalThis.__nativeModules).forEach(factory=>factory({},{},()=>({})));`,
      world,
    )
  }
  const manager = {
    getConversation: () => ({}),
    requestClient: { getAppServerVersion: () => 'fixture' },
    sendRequest: vi.fn(async (method: string, request: unknown, options: unknown) => {
      calls.push({ method, request, options })
      return request
    }),
  }
  return { world, manager, calls }
}

describe('split input and helper native submission', () => {
  it.each([false, true])('preserves the admitted request through the helper branches (%s)', async toolOutput => {
    const { world, manager, calls } = runtime()
    const image = { type: 'localImage', path: '/synthetic/image.png' }
    const draft = await world.draft({
      context: { __cordisxOperationToken: token },
      prompt: 'fixture',
      openingInput: { input: [image] },
    })
    expect(draft.input).toEqual([image])
    expect(draft.configOverrides['cordisx.operation_token']).toBe(token)
    expect(draft.responsesapiClientMetadata['cordisx.operation_token']).toBe(token)
    const first = await world.first({ ...draft, config: draft.configOverrides, input: draft.input })
    expect(first.input).toEqual([image])
    expect(first.config['cordisx.operation_token']).toBe(token)
    const existing = await world.existing({
      context: { __cordisxOperationToken: token, input: [image] },
      targetConversationId: 'fixture-thread',
      clientUserMessageId: 'fixture-message',
    })
    expect(existing.config['cordisx.operation_token']).toBe(token)
    const result = await world.dispatch({ manager, operation: { request: { ...existing, toolOutput } } })
    expect(result.input).toEqual([image])
    expect(result.config).toEqual({ native: true, 'cordisx.operation_token': token })
    expect(calls).toHaveLength(1)
    expect((calls[0] as any).method).toBe('turn/start')
  })
  it('retains the queue admission and refuses submission without a valid binding', async () => {
    const { world } = runtime()
    world.__cordisxNativeSubmitHook = vi.fn(async () => ({
      allow: true,
      operationToken: token,
      queueAdmission: 'synthetic-queue-admission',
      queueKind: 'queue',
    }))
    const input = {
      clearStopTurnConfirmation: vi.fn(),
      composerController: {},
      submitTarget: { type: 'local' },
      isResponseInProgress: true,
      conversationId: 'fixture-thread',
      defaultFollowUpSubmitAction: 'queue',
      options: {},
    }
    expect((await world.submit(input)).__cordisxQueueAdmission).toBe('synthetic-queue-admission')
    world.__cordisxNativeQueueCarrierReady = false
    expect(await world.submit(input)).toBeUndefined()
  })
  it.each([false, true])('keeps the admitted token through both model normalization modes (%s)', async mode => {
    const { world, manager } = runtime()
    world.useCollaboration = mode
    const result = await world.normalize(manager, 'fixture-thread', {
      context: {},
      request: { input: 'fixture', config: { 'cordisx.operation_token': token } },
    })
    expect(result.request.config['cordisx.operation_token']).toBe(token)
    expect(mode ? result.request.collaborationMode : result.request.model).toBeNull()
  })
  it('does not create authority for a native request without an admission token', async () => {
    const { world, manager } = runtime()
    const draft = await world.draft({ context: {}, prompt: 'fixture' })
    expect(draft.configOverrides).toEqual({ safe: 'retained' })
    expect(draft.responsesapiClientMetadata).toEqual({ native: true })
    const result = await world.dispatch({ manager, operation: { request: { input: 'fixture' } } })
    expect(result.config).toEqual({ native: true })
  })
  it.each([
    [
      'opening input is not the forwarded value',
      (source: string) => source.replace('openingInput!=null?openingInput:', 'openingInput!=null?unrelated:'),
    ],
    [
      'normalizer selects an unproved request',
      (source: string) => source.replace('let current=prepared.request', 'let current=unrelated.request'),
    ],
    [
      'helper substitutes a request in one branch',
      (source: string) =>
        source.replace('message=request,sendOptions=options', 'message=unrelated,sendOptions=options'),
    ],
    [
      'helper mutates the admitted request',
      (source: string) =>
        source.replace(
          'return hasToolOutput(request.toolOutput)',
          'request.config={};return hasToolOutput(request.toolOutput)',
        ),
    ],
    [
      'helper has a competing send',
      (source: string) =>
        source.replace(
          'return hasToolOutput(request.toolOutput)',
          "manager.sendRequest('turn/start',request,options);return hasToolOutput(request.toolOutput)",
        ),
    ],
    [
      'helper is shadowed in the caller',
      (source: string) =>
        source.replace(
          'let prepared={request:n.request};',
          'let sendViaHelper=unrelated;let prepared={request:n.request};',
        ),
    ],
  ])('fails closed when %s', (_label, change) => {
    const source = fixture()
    source[0]!.source = change(source[0]!.source)
    source[1]!.source = change(source[1]!.source)
    expect(() => analyzeNativeSubmissionTransforms(source)).toThrow()
  })
  it('rejects duplicate helper definitions and changed resource bytes', () => {
    const ambiguous = fixture()
    ambiguous[1]!.source = ambiguous[1]!.source.replace(helper, helper + helper)
    expect(() => analyzeNativeSubmissionTransforms(ambiguous)).toThrow()

    const source = fixture()
    const analysis = analyzeNativeSubmissionTransforms(source)
    for (const transform of analysis.transforms) {
      const original = source.find(resource => resource.url === transform.url)!.source
      expect(transform.transform(original).anchorMatches).toBe(1)
      expect(() => transform.transform(original + '\n')).toThrow()
    }
    expect(() => analyzeNativeSubmissionTransforms([])).toThrow()
  })
})
