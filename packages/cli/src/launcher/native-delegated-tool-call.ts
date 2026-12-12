import { reviewedInlineImages } from './session-image-admission.js'
import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { argumentDigest } from '../../assets/launcher/native-delegation-evidence.mjs'
import { callerThreadId, callerTurnId } from './agent-bridge-context.js'
import { formatMessageEnvelopeHeader } from './message-envelope.js'

type Data = Record<string, unknown>
const row = (value: unknown): Data => value && typeof value === 'object' && !Array.isArray(value) ? value as Data : {}
const current = new AsyncLocalStorage<{
  tool: string
  source: string
  turn: string
  call: string
  digest: string
  operationId?: unknown
  session: string
  method: string
  expectedTurn?: unknown
  imageModel: string | undefined
  content: string
  socketLive: () => boolean
}>()

/** Only the owner-authenticated stdio connection can establish this context. */
export function withNativeToolCall<T>(
  operation: unknown,
  input: unknown,
  metadata: unknown,
  socketLive: () => boolean,
  run: () => T,
): T {
  const args = row(input), meta = row(metadata)
  const source = callerThreadId(meta), turn = callerTurnId(meta)
  const call = meta['openai/toolCallId'] ?? meta['openai/tool_call_id'] ?? meta.callId
  if (
    !source || !turn || typeof call !== 'string' || !call || call.length > 512
    || meta['cordisx/channelContext'] !== undefined
    || typeof args.sessionId !== 'string' || args.sessionId === source
  ) return run()
  const legacy = operation === 'session:send_message' && args.app === 'codex'
  const params = row(args.params)
  const imageModel = !legacy && args.mode === 'start' && typeof params.model === 'string'
      && params.model.length > 0 && params.model.length <= 256 && reviewedInlineImages(params.input)
    ? params.model
    : undefined
  if (
    !legacy
    && (operation !== 'unified-session:send' || args.runtime !== 'codex'
      || !['start', 'steer'].includes(String(args.mode))
      || Object.keys(params).some(key => key !== 'input' && !(imageModel && key === 'model')))
  ) return run()
  const content = legacy ? [{ type: 'text', text: args.prompt, text_elements: [] }] : params.input
  if (
    !Array.isArray(content) || !content.length
    || !imageModel && content.some(item => row(item).type !== 'text' || typeof row(item).text !== 'string')
  ) return run()
  return current.run({
    source,
    turn,
    call,
    tool: legacy ? 'send_message' : 'session_send',
    digest: argumentDigest(args),
    operationId: args.operationId,
    session: args.sessionId,
    method: args.mode === 'steer' ? 'turn/steer' : 'turn/start',
    expectedTurn: args.turnId,
    imageModel,
    content: argumentDigest(content),
    socketLive,
  }, run)
}

export function exactNativeToolWitness(method: string, params: Readonly<Data>) {
  const op = current.getStore()
  if (
    !op || op.method !== method || params.threadId !== op.session || typeof params.clientUserMessageId !== 'string'
    || !params.clientUserMessageId || op.operationId !== undefined && op.operationId !== params.clientUserMessageId
    || params.expectedTurnId !== op.expectedTurn || params.model !== op.imageModel
    || Object.keys(params).some(key =>
      !['threadId', 'expectedTurnId', 'input', 'clientUserMessageId'].includes(key)
      && !(key === 'model' && op.imageModel)
    )
    || !Array.isArray(params.input) || params.input.length < 2 || argumentDigest(params.input.slice(1)) !== op.content
  ) return undefined
  const legacyMarker = JSON.stringify({
    kind: 'agent-delegated',
    sessionId: op.source,
    operationId: params.clientUserMessageId,
  })
  let v2Digest: string | undefined
  try {
    const v2Marker = formatMessageEnvelopeHeader({
      kind: 'agent-delegated',
      operationId: params.clientUserMessageId,
      source: { originSession: { sessionId: op.source } },
    })
    v2Digest = argumentDigest({ type: 'text', text: v2Marker, text_elements: [] })
  } catch { /* Fail closed if source/operationId cannot form a valid v2 header. */ }
  const inputDigest = argumentDigest(params.input[0])
  const legacyDigest = argumentDigest({
    type: 'text',
    text: '[CordisX delegated input ' + legacyMarker + ']',
    text_elements: [],
  })
  if (inputDigest !== v2Digest && inputDigest !== legacyDigest) return undefined
  return {
    source: op.source,
    turn: op.turn,
    call: op.call,
    tool: op.tool,
    digest: op.digest,
    socketLive: op.socketLive,
  }
}

/** Keep the socket liveness test inside its own launch; only an opaque lookup leaves this process. */
export class NativeDelegatedCalls {
  private readonly requests = new Map<string, (scope: Readonly<Data>) => boolean>()
  private readonly activeByTarget = new Map<string, number>()

  current(scope: Readonly<Data>) {
    return typeof scope.checkRef === 'string' && this.requests.get(scope.checkRef)?.(scope) === true
  }

  async send(method: string, params: Readonly<Data>, dispatch: (witness?: Data) => Promise<unknown>) {
    const grant = exactNativeToolWitness(method, params)
    const target = params.threadId
    if (!grant || typeof target !== 'string' || (this.activeByTarget.get(target) ?? 0) >= 128) return await dispatch()
    const { socketLive, ...identifiers } = grant
    const checkRef = randomUUID()
    this.activeByTarget.set(target, (this.activeByTarget.get(target) ?? 0) + 1)
    this.requests.set(checkRef, scope =>
      socketLive() && scope.threadId === params.threadId
      && scope.source === grant.source && scope.turn === grant.turn)
    try {
      return await dispatch({ ...identifiers, checkRef })
    } finally {
      this.requests.delete(checkRef)
      const remaining = (this.activeByTarget.get(target) ?? 1) - 1
      if (remaining > 0) this.activeByTarget.set(target, remaining)
      else this.activeByTarget.delete(target)
    }
  }
}
