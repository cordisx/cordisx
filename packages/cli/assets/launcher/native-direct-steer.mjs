import { validNativeQueueTurn } from './native-queue-wire.mjs'

// Stable message IDs remain fenced for their active turn, including uncertain writes.
const operations = new Map()
const requests = new Map()

export function settleDirectDesktopSteer(message) {
  if (message?.method === undefined && message?.id !== undefined) {
    const operation = requests.get(message.id)
    if (operation && !operation.stable) operations.delete(operation.key)
    requests.delete(message.id)
  }
  if (message?.method === 'turn/completed' && typeof message.params?.threadId === 'string') {
    const turnId = message.params.turn?.id ?? message.params.turnId
    for (const [key, operation] of operations) {
      if (operation.thread === message.params.threadId && operation.turn === turnId) operations.delete(key)
    }
    for (const [id, operation] of requests) {
      if (operation.thread === message.params.threadId && operation.turn === turnId) {
        requests.delete(id)
      }
    }
  }
}

/** Scope applies only to the intermediary's Desktop stdin, never the control-peer bridge. */
export async function prepareDirectDesktopSteer(message, ports) {
  const params = message?.params
  const id = value => typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\0\r\n]/u.test(value)
  if (
    message?.method !== 'turn/steer' || !params || !id(params.threadId) || !id(params.expectedTurnId)
    || !(id(message.id) || Number.isSafeInteger(message.id))
    || (params.clientUserMessageId != null && !id(params.clientUserMessageId))
    // The text-only candidate retains the existing attachment admission path.
    || !Array.isArray(params.input)
    || params.input.some(item => !item || !['text', 'skill', 'mention'].includes(item.type))
  ) return undefined
  const operation = JSON.stringify([
    params.threadId,
    params.expectedTurnId,
    params.clientUserMessageId == null ? ['rpc', message.id] : ['message', params.clientUserMessageId],
  ])
  if (operations.has(operation) || requests.has(message.id)) return undefined
  const record = {
    key: operation,
    thread: params.threadId,
    turn: params.expectedTurnId,
    stable: params.clientUserMessageId != null,
  }
  operations.set(operation, record)
  requests.set(message.id, record)
  const notWritten = () => {
    if (operations.get(operation) === record) operations.delete(operation)
    if (requests.get(message.id) === record) requests.delete(message.id)
  }
  const observe = async () => {
    const thread = (await ports.nativeCall('thread/read', { threadId: params.threadId, includeTurns: false }))?.thread
    if (
      thread?.id !== params.threadId || thread.status?.type !== 'active'
      || typeof thread.modelProvider !== 'string'
      || !validNativeQueueTurn(message, '')
    ) return undefined
    const route = ports.remoteThreadGeneration(thread.id, thread.modelProvider)
    if (!route) return undefined
    const page = await ports.nativeCall('thread/turns/list', {
      threadId: thread.id,
      limit: 1,
      itemsView: 'notLoaded',
      sortDirection: 'desc',
    })
    const turn = Array.isArray(page?.data) && page.data.length === 1 ? page.data[0] : undefined
    if (turn?.id !== params.expectedTurnId || turn.status !== 'inProgress') return undefined
    const stamp = await ports.controlCall('direct-steer-scope', {
      threadId: thread.id,
      providerId: thread.modelProvider,
      turn: turn.id,
    })
    if (typeof stamp !== 'string' || !/^[a-f0-9]{64}$/u.test(stamp)) return undefined
    return JSON.stringify([thread.id, thread.modelProvider, turn.id, route, stamp])
  }
  const initial = await observe().catch(() => undefined)
  if (!initial) {
    notWritten()
    return undefined
  }
  let consumed = false
  const [, providerId, turnId, , stamp] = JSON.parse(initial)
  const authorize = async () => {
    if (consumed) return false
    consumed = true
    const current = await observe().catch(() => undefined) === initial
    if (!current) {
      notWritten()
    }
    return current
  }
  authorize.notWritten = notWritten
  authorize.atDispatch = async () => {
    if (operations.get(operation) !== record || requests.get(message.id) !== record) return false
    const current = await ports.controlCall('direct-steer-scope', {
      threadId: params.threadId,
      providerId,
      turn: turnId,
    }).catch(() => undefined)
    return current === stamp && operations.get(operation) === record && requests.get(message.id) === record
  }
  authorize.atDispatch.current = () =>
    operations.get(operation) === record && requests.get(message.id) === record
  return authorize
}
