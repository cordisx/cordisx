import { randomUUID } from 'node:crypto'
import { inspectNativeQueueWire, validNativeQueueTurn } from './native-queue-wire.mjs'

const reads = new Set(['thread/read', 'thread/items/list', 'thread/turns/list', 'thread/list', 'model/list'])

/** Reserve one thread against concurrent Host and Desktop mutations through the final native write. */
export function createNativeQueueGate({ logicalWriteFence, switching, recoveringTurns, lifecyclePending }) {
  const active = new Map()
  function available(threadId, expectedTurnId) {
    if (expectedTurnId !== undefined) return logicalWriteFence.canSteer(threadId, expectedTurnId)
    const fence = logicalWriteFence.acquire(threadId)
    return fence !== undefined && logicalWriteFence.release(threadId, fence)
  }
  return {
    begin(threadId, expectedTurnId) {
      if (
        active.size >= 128 || active.has(threadId) || switching.has(threadId) || recoveringTurns.has(threadId)
        || lifecyclePending(threadId)
      ) throw new Error('Queue thread unavailable')
      if (!available(threadId, expectedTurnId)) throw new Error('Queue thread busy')
      const token = randomUUID()
      active.set(threadId, token)
      switching.add(threadId)
      return token
    },
    current(threadId, token, expectedTurnId) {
      return active.get(threadId) === token && switching.has(threadId) && !recoveringTurns.has(threadId)
        && !lifecyclePending(threadId) && available(threadId, expectedTurnId)
    },
    handoff(threadId, token, requestId, expectedTurnId) {
      return active.get(threadId) === token && switching.has(threadId) && !recoveringTurns.has(threadId)
        && !lifecyclePending(threadId) && logicalWriteFence.canWriteQueued(threadId, expectedTurnId, requestId)
    },
    permits(message, token, sourceThreadId) {
      const threadId = sourceThreadId ?? message?.params?.threadId
      return typeof message?.method !== 'string' || reads.has(message.method) || typeof threadId !== 'string'
        || !active.has(threadId) || active.get(threadId) === token
    },
    end(threadId, token) {
      if (active.get(threadId) !== token) return
      active.delete(threadId)
      switching.delete(threadId)
    },
  }
}

/** Consume a durable row grant only for its exact native request, immediately before forwarding. */
export async function dispatchNativeQueue(message, ports) {
  let parsed, original
  try {
    parsed = inspectNativeQueueWire(message)
    if (parsed.marked) {
      const source = ports.originalMessage ?? message
      original = inspectNativeQueueWire(source)
      if (
        !original.marked || source.id !== message.id || source.method !== message.method
        || original.token !== parsed.token || original.threadId !== parsed.threadId
        || original.queueId !== parsed.queueId || original.payloadDigest !== parsed.payloadDigest
        || original.newlinePayloadDigest !== parsed.newlinePayloadDigest
        || original.contextDigest !== parsed.contextDigest
        || original.kind !== parsed.kind || original.expectedTurnId !== parsed.expectedTurnId
      ) throw new Error('Queued request changed during preparation')
    }
  } catch {
    await ports.reject('Queued message could not be verified. Original request was not sent.')
    return true
  }
  if (!parsed.marked) return false
  let gate, abandonToken, reserved = false, authorizationStarted = false, authorized = false, attempted = false
  let pinned = false
  try {
    if (ports.desktopCalls.has(message.id) || ports.desktopCalls.size >= 128) throw new Error('Queue request busy')
    gate = ports.gate.begin(parsed.threadId, parsed.kind === 'steer' ? parsed.expectedTurnId : undefined)
    const prepared = await ports.controlCall('queue-reserve', {
      ticket: parsed.token,
      threadId: parsed.threadId,
      queueId: parsed.queueId,
      payloadDigest: parsed.payloadDigest,
      contextDigest: parsed.contextDigest,
      ...(parsed.newlinePayloadDigest === undefined ? {} : { newlinePayloadDigest: parsed.newlinePayloadDigest }),
      requestId: message.id,
      ...(parsed.kind === 'steer' ? { kind: 'steer', expectedTurnId: parsed.expectedTurnId } : {}),
    })
    reserved = true
    if (
      !prepared || prepared.selection?.threadId !== parsed.threadId
      || typeof prepared.abandonToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(prepared.abandonToken)
      || prepared.stripFinalNewline !== undefined
        && (prepared.stripFinalNewline !== true || parsed.newlinePayloadDigest === undefined)
      || !validNativeQueueTurn(ports.originalMessage ?? message, prepared.selection.model)
      || message.params.model != null && message.params.model !== prepared.selection.model
    ) throw new Error('Queued request changed')
    abandonToken = prepared.abandonToken
    if (await ports.tracking.pinQueue() !== true) throw new Error('Queued execution settings changed')
    pinned = true
    const params = message.params
    if (prepared.stripFinalNewline === true) params.input[0].text = params.input[0].text.slice(0, -1)
    if (Object.keys(parsed.cleanMetadata).length) params.responsesapiClientMetadata = parsed.cleanMetadata
    else delete params.responsesapiClientMetadata
    if (parsed.kind === 'queue') params.model = prepared.selection.model
    authorizationStarted = true
    if (await ports.controlCall('queue-authorize', { requestId: message.id }) !== true) {
      throw new Error('Queued authorization unavailable')
    }
    authorized = true
    // An observation may have arrived while authorization was in flight.
    // Recheck the held execution snapshot before attempting the native write.
    if (await ports.tracking.pinQueue() !== true) throw new Error('Queued execution settings changed')
    if (!ports.gate.current(parsed.threadId, gate, parsed.kind === 'steer' ? parsed.expectedTurnId : undefined)) {
      throw new Error('Queue thread changed')
    }
    ports.desktopCalls.set(message.id, {
      queue: true,
      method: message.method,
      ...(parsed.kind === 'steer' ? { expectedTurnId: parsed.expectedTurnId } : {}),
    })
    attempted = true
    const guard = async () => true
    const current = () =>
      ports.gate.handoff(parsed.threadId, gate, message.id, parsed.kind === 'steer' ? parsed.expectedTurnId : undefined)
    guard.atDispatch = async () =>
      current() && await ports.controlCall('queue-validate-write', { requestId: message.id }) === true && current()
    guard.atDispatch.current = current
    await ports.forwardNative(JSON.stringify(message), gate, undefined, guard)
    return true
  } catch (error) {
    if (error?.nativeNotWritten) attempted = false
    if (attempted) await ports.tracking.uncertain()
    ports.desktopCalls.delete(message.id)
    let releaseUncertain = false
    if (reserved) {
      const released = !attempted && authorized && abandonToken !== undefined
        ? await ports.controlCall('queue-abandon', { requestId: message.id, abandonToken }).catch(() => false)
        : false
      releaseUncertain = !attempted && authorizationStarted && released !== true
      if (released !== true) await ports.controlCall('queue-complete', { requestId: message.id }).catch(() => undefined)
    }
    await ports.reject(
      attempted
        ? 'Queued message outcome is unknown. Check the conversation before retrying.'
        : releaseUncertain
        ? 'Queued message was not sent, but its retry state is unavailable. Check the conversation before retrying.'
        : 'Queued message could not be verified. Original request was not sent.',
    )
    return true
  } finally {
    if (pinned) await ports.tracking.unpinQueue().catch(() => undefined)
    if (gate !== undefined) ports.gate.end(parsed.threadId, gate)
  }
}

/** Never present an unmatched native steer receipt as a successful follow-up. */
export function nativeQueueResponse(message, operation, line) {
  if (operation.method !== 'turn/steer') return line
  const error = message.error
  if (
    error && typeof error === 'object' && Number.isInteger(error.code) && typeof error.message === 'string'
    && message.result === undefined
  ) {
    return line
  }
  if (error === undefined && message.result?.turnId === operation.expectedTurnId) return line
  return {
    id: message.id,
    error: { code: -32000, message: 'Follow-up outcome is unknown. Check the conversation before retrying.' },
  }
}
