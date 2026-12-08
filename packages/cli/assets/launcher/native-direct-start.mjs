import { nativeProviderFailure } from './native-provider-errors.mjs'

const operations = new Map()
const requests = new Map()
const valid = value => typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\0\r\n]/u.test(value)

/** Retain unknown outcomes; release successful IDs only after the corresponding turn completes. */
export function settleDirectDesktopStart(message) {
  if (message?.method === undefined && message?.id !== undefined) {
    const record = requests.get(message.id)
    if (!record) return
    const turn = message.error === undefined ? message.result?.turn?.id : undefined
    if (valid(turn)) record.turn = turn
    const knownRejected = message.result === undefined && (
      nativeProviderFailure(message) === record.providerId
      || message.error?.code === -32600 && message.error.message === `thread not found: ${record.thread}`
    )
    if (!record.stable || knownRejected || valid(turn) && record.completedTurn === turn) operations.delete(record.key)
    requests.delete(message.id)
  }
  if (message?.method === 'turn/completed' && valid(message.params?.threadId)) {
    const turn = message.params.turn?.id ?? message.params.turnId
    if (!valid(turn)) return
    for (const [key, record] of operations) {
      if (record.thread !== message.params.threadId) continue
      if (record.turn === turn) operations.delete(key)
      else if (record.turn === undefined) record.completedTurn = turn
    }
  }
}

/** Direct Desktop input may use the already bound same-owner remote session. */
export async function prepareDirectDesktopStart(message, ports) {
  const params = message?.params
  const refusal = reason => {
    try {
      ports.onRefusal?.(reason)
    } catch { /* Diagnostics never control dispatch. */ }
    return undefined
  }
  if (
    message?.method !== 'turn/start' || !params || !valid(params.threadId)
    || !(valid(message.id) || Number.isSafeInteger(message.id))
    || (params.clientUserMessageId != null && !valid(params.clientUserMessageId))
    // Native Desktop can send an empty input alongside toolOutput. Preserve
    // the complete frame and let app-server validate its own payload.
    || !Array.isArray(params.input)
  ) return refusal('direct-start-shape')
  const key = JSON.stringify([
    params.threadId,
    params.clientUserMessageId == null ? ['rpc', message.id] : ['message', params.clientUserMessageId],
  ])
  if (operations.has(key) || requests.has(message.id)) return refusal('direct-start-duplicate')
  const record = { key, thread: params.threadId, stable: params.clientUserMessageId != null }
  operations.set(key, record)
  requests.set(message.id, record)
  const notWritten = () => {
    if (operations.get(key) === record) operations.delete(key)
    if (requests.get(message.id) === record) requests.delete(message.id)
  }
  const observe = async () => {
    let thread
    try {
      thread = (await ports.nativeCall('thread/read', { threadId: params.threadId, includeTurns: false }))?.thread
    } catch {
      return refusal('direct-start-read')
    }
    // The native server is authoritative for whether this target can start a
    // turn. A stale/missing status must not masquerade as an authorization
    // failure while the same target, provider, route and lease remain bound.
    if (thread?.id !== params.threadId || !valid(thread.modelProvider)) return refusal('direct-start-target')
    const explicitProvider = params.modelProvider ?? params.config?.model_provider
    if (explicitProvider != null && explicitProvider !== thread.modelProvider) return refusal('direct-start-provider')
    const route = ports.remoteThreadGeneration(thread.id, thread.modelProvider)
    if (!route) return refusal('direct-start-route')
    if (ports.source && !ports.source.current()) return refusal('direct-start-scope')
    const input = {
      threadId: thread.id,
      providerId: thread.modelProvider,
      turn: ports.source?.turn ?? `direct-start:${String(message.id)}`,
      ...(ports.source ? { source: ports.source.source } : {}),
      ...(typeof params.model === 'string' ? { model: params.model } : {}),
    }
    let stamp
    try {
      stamp = await ports.controlCall('direct-start-scope', input)
    } catch {
      return refusal('direct-start-scope')
    }
    if (typeof stamp !== 'string' || !/^[a-f0-9]{64}$/u.test(stamp)) return refusal('direct-start-scope')
    if (ports.source && !ports.source.current()) return refusal('direct-start-scope')
    return { key: JSON.stringify([thread.id, thread.modelProvider, route, stamp]), input, stamp }
  }
  const initial = await observe().catch(() => undefined)
  if (!initial) {
    notWritten()
    return undefined
  }
  record.providerId = initial.input.providerId
  let consumed = false
  const authorize = async () => {
    if (consumed) return false
    consumed = true
    const current = await observe().catch(() => undefined)
    if (current?.key === initial.key) return true
    refusal('direct-start-revalidate')
    notWritten()
    return false
  }
  authorize.notWritten = notWritten
  authorize.atDispatch = async () => {
    if (
      operations.get(key) !== record || requests.get(message.id) !== record
      || ports.source && !ports.source.current()
    ) return false
    const stamp = await ports.controlCall('direct-start-scope', initial.input).catch(() => undefined)
    const current = stamp === initial.stamp && operations.get(key) === record && requests.get(message.id) === record
      && (!ports.source || ports.source.current())
    if (!current) refusal('direct-start-dispatch')
    return current
  }
  authorize.atDispatch.current = () =>
    operations.get(key) === record && requests.get(message.id) === record
    && (!ports.source || ports.source.current())
  return authorize
}
