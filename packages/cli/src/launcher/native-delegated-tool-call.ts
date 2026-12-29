import { hasSessionImage, reviewedInlineImages } from './session-image-admission.js'
import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { argumentDigest } from '../../assets/launcher/native-delegation-evidence.mjs'
import { callerThreadId, callerTurnId } from './agent-bridge-context.js'
import { formatMessageEnvelopeHeader } from './message-envelope.js'

type Data = Record<string, unknown>
const row = (value: unknown): Data => value && typeof value === 'object' && !Array.isArray(value) ? value as Data : {}
const plainObject = (value: unknown): Data | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Data : undefined

const ENVELOPE_PARAM_KEYS = new Set(['input', 'threadId', 'expectedTurnId', 'clientUserMessageId'])

export function isReservedNativeConfigKey(key: string): boolean {
  return key === 'cordisx.model_service_options' || key === 'model_provider' || key === 'model_providers'
    || key.startsWith('model_providers.') || key === 'model'
}

export type CodexSessionSendValidation =
  | { readonly ok: true; readonly params: Data }
  | { readonly ok: false; readonly field?: string; readonly message?: string }

/**
 * Single source of truth for Codex `session_send` parameter validation shared
 * between `SessionNativeOperations.send` and `withNativeToolCall` witness capture.
 * Standard Codex App Server turn parameters (`approvalPolicy`, `sandboxPolicy`,
 * `effort`, `summary`, `cwd`, `personality`, `serviceTier`, `model`, etc.) are
 * allowed and bound into the exact-invocation witness digest.
 */
export function validateCodexSessionSendParams(args: Readonly<Data>): CodexSessionSendValidation {
  const params = plainObject(args.params)
  if (!params) return { ok: false, field: 'params', message: 'session_send requires a params object.' }
  const rawInput = params.input
  const normalizedInput = typeof rawInput === 'string'
    ? (rawInput.length > 0 && rawInput.length <= 100_000
      ? [{ type: 'text', text: rawInput, text_elements: [] }]
      : undefined)
    : rawInput
  if (!Array.isArray(normalizedInput) || normalizedInput.length === 0) {
    return {
      ok: false,
      field: 'params.input',
      message: 'session_send requires a non-empty params.input string or array.',
    }
  }
  if (params.threadId !== undefined && params.threadId !== args.sessionId) {
    return { ok: false, field: 'params.threadId', message: 'params.threadId must match sessionId when provided.' }
  }
  if (args.mode === 'steer') {
    if (params.expectedTurnId !== undefined && params.expectedTurnId !== args.turnId) {
      return {
        ok: false,
        field: 'params.expectedTurnId',
        message: 'params.expectedTurnId must match turnId when mode is steer.',
      }
    }
  } else if (params.expectedTurnId !== undefined) {
    return {
      ok: false,
      field: 'params.expectedTurnId',
      message: 'params.expectedTurnId is only allowed when mode is steer.',
    }
  }
  if (
    params.clientUserMessageId !== undefined
    && args.operationId !== undefined
    && params.clientUserMessageId !== args.operationId
  ) {
    return {
      ok: false,
      field: 'params.clientUserMessageId',
      message: 'params.clientUserMessageId must match operationId when provided.',
    }
  }
  if (params.modelProvider !== undefined) {
    return {
      ok: false,
      field: 'params.modelProvider',
      message:
        "Parameter 'modelProvider' is not allowed in session_send params; use session_update(action: 'provider') to switch providers.",
    }
  }
  if (params.config !== undefined) {
    const config = plainObject(params.config)
    if (!config) {
      return {
        ok: false,
        field: 'params.config',
        message: "Parameter 'config' in session_send params must be an object without reserved provider/model keys.",
      }
    }
    const reserved = Object.keys(config).find(isReservedNativeConfigKey)
    if (reserved !== undefined) {
      return {
        ok: false,
        field: `params.config.${reserved}`,
        message: `Reserved native config key '${reserved}' is not allowed in session_send params.`,
      }
    }
  }
  return { ok: true, params: rawInput === normalizedInput ? params : { ...params, input: normalizedInput } }
}

function forwardedTurnParams(params: Readonly<Data>): Data {
  const forwarded: Data = {}
  for (const [key, value] of Object.entries(params)) {
    if (ENVELOPE_PARAM_KEYS.has(key) || value === undefined) continue
    forwarded[key] = value
  }
  return forwarded
}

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
  extraParams: string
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
  let content: unknown
  let extraParams: Data
  if (legacy) {
    if (typeof args.prompt !== 'string') return run()
    content = [{ type: 'text', text: args.prompt, text_elements: [] }]
    extraParams = {}
  } else {
    if (
      operation !== 'unified-session:send' || args.runtime !== 'codex'
      || !['start', 'steer'].includes(String(args.mode))
    ) return run()
    const validation = validateCodexSessionSendParams(args)
    if (!validation.ok) return run()
    content = validation.params.input
    if (hasSessionImage(content) && !reviewedInlineImages(content)) return run()
    extraParams = forwardedTurnParams(validation.params)
  }
  if (!Array.isArray(content) || !content.length) return run()
  return current.run({
    source,
    turn,
    call,
    tool: legacy ? 'send_message' : 'session_send',
    digest: argumentDigest(args),
    operationId: args.operationId,
    session: args.sessionId,
    method: !legacy && args.mode === 'steer' ? 'turn/steer' : 'turn/start',
    expectedTurn: !legacy && args.mode === 'steer' ? args.turnId : undefined,
    extraParams: argumentDigest(extraParams),
    content: argumentDigest(content),
    socketLive,
  }, run)
}

export function exactNativeToolWitness(method: string, params: Readonly<Data>) {
  const op = current.getStore()
  if (
    !op || op.method !== method || params.threadId !== op.session || typeof params.clientUserMessageId !== 'string'
    || !params.clientUserMessageId || op.operationId !== undefined && op.operationId !== params.clientUserMessageId
    || params.expectedTurnId !== op.expectedTurn
    || argumentDigest(forwardedTurnParams(params)) !== op.extraParams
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
