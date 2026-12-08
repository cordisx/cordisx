import { nativeAdmissionError } from './native-provider-errors.mjs'
import { randomUUID } from 'node:crypto'
import { inspectNativeQueueWire, validNativeQueueTurn } from './native-queue-wire.mjs'
import { prepareCompactQueueImage } from './native-queue-local-image.mjs'

const reads = new Set(['thread/read', 'thread/items/list', 'thread/turns/list', 'thread/list', 'model/list'])

/** Preserve existing recovery fences for both queued and direct Desktop writes. */
export function nativeRecoveryRejection(method, threadId, queueWrite, uncertainSwitches, recoveringTurns, switching) {
  const mutates = queueWrite
    || ['turn/start', 'turn/addUserMessage', 'turn/steer', 'thread/resume', 'thread/unsubscribe'].includes(method)
  if (uncertainSwitches.has(threadId)) {
    if (['thread/resume', 'thread/unsubscribe', 'turn/interrupt'].includes(method)) {
      uncertainSwitches.set(threadId, undefined)
    }
    if (queueWrite || ['turn/start', 'turn/addUserMessage', 'turn/steer'].includes(method)) {
      return 'Provider switch status is uncertain. Reopen this conversation before sending.'
    }
  }
  if (mutates && (recoveringTurns.has(threadId) || switching.has(threadId))) {
    return 'Thread recovery is in progress. Wait before sending another message.'
  }
}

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

export function dispatchMeasuredNativeQueue(message, diagnostics, { writeResponse, ...ports }) {
  const reject = (text, code) =>
    writeResponse({
      id: message.id,
      error: code ? nativeAdmissionError(code) : { code: -32000, message: text },
    })
  return diagnostics.measure(
    message,
    'queue-dispatch',
    () => dispatchNativeQueue(message, diagnostics.queuePorts(message, { ...ports, reject })),
  )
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
        || original.inlineInputDigest !== parsed.inlineInputDigest
        || original.hasImage !== parsed.hasImage
        || original.kind !== parsed.kind || original.expectedTurnId !== parsed.expectedTurnId
      ) throw new Error('Queued request changed during preparation')
    }
  } catch {
    await ports.reject('Queued message could not be verified. Original request was not sent.')
    return true
  }
  if (!parsed.marked) return false
  let gate, abandonToken, reserved = false, authorizationStarted = false, authorized = false, attempted = false
  let imageUnavailable = false
  let pinned = false
  try {
    if (ports.desktopCalls.has(message.id) || ports.desktopCalls.size >= 128) throw new Error('Queue request busy')
    gate = ports.gate.begin(parsed.threadId, parsed.kind === 'steer' ? parsed.expectedTurnId : undefined)
    const compact = await prepareCompactQueueImage(ports.originalMessage ?? message, original, ports.readThread)
      .catch(() => undefined)
    const prepared = await ports.controlCall('queue-reserve', {
      ticket: parsed.token,
      threadId: parsed.threadId,
      queueId: parsed.queueId,
      payloadDigest: parsed.payloadDigest,
      contextDigest: parsed.contextDigest,
      ...(compact ? { compactImageDigest: compact.digest } : {}),
      ...(parsed.newlinePayloadDigest === undefined ? {} : { newlinePayloadDigest: parsed.newlinePayloadDigest }),
      requestId: message.id,
      ...(parsed.hasImage === true ? { hasImage: true } : {}),
      ...(parsed.kind === 'steer' ? { kind: 'steer', expectedTurnId: parsed.expectedTurnId } : {}),
    })
    reserved = true
    if (
      !prepared || prepared.selection?.threadId !== parsed.threadId
      || typeof prepared.abandonToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(prepared.abandonToken)
      || prepared.stripFinalNewline !== undefined
        && (prepared.stripFinalNewline !== true || parsed.newlinePayloadDigest === undefined)
      || prepared.compactImage === true && !compact
      || !validNativeQueueTurn(
        ports.originalMessage ?? message,
        prepared.selection.model,
        prepared.compactImage === true,
      )
      || message.params.model != null && message.params.model !== prepared.selection.model
    ) throw new Error('Queued request changed')
    abandonToken = prepared.abandonToken
    if (await ports.tracking.pinQueue() !== true) throw new Error('Queued execution settings changed')
    pinned = true
    const params = message.params
    if (prepared.stripFinalNewline === true) params.input[0].text = params.input[0].text.slice(0, -1)
    if (prepared.compactImage === true && params.responsesapiClientMetadata.workspace_kind === 'project') {
      parsed.cleanMetadata.workspace_kind = 'project'
    }
    if (Object.keys(parsed.cleanMetadata).length) params.responsesapiClientMetadata = parsed.cleanMetadata
    else delete params.responsesapiClientMetadata
    if (parsed.kind === 'queue') params.model = prepared.selection.model
    const frozen = prepared.compactImage === true ? await compact.freeze() : undefined
    if (prepared.compactImage === true && !frozen) throw new Error('Queued image changed')
    authorizationStarted = true
    const authorization = await ports.controlCall('queue-authorize', {
      requestId: message.id,
      ...(frozen ? { imageBytesDigest: frozen.digest } : {}),
    })
    imageUnavailable = authorization === 'image-unavailable'
    if (authorization !== true) {
      throw new Error('Queued authorization unavailable')
    }
    authorized = true
    // An observation may have arrived while authorization was in flight.
    // Recheck the held execution snapshot before attempting the native write.
    if (prepared.compactImage === true) {
      if (!await compact.projectCurrent()) throw new Error('Queued project changed')
      // App Server consumes the exact bytes checked against the selected row.
      // A replacement at the original path after this check cannot change them.
      params.input = [params.input[0], ...frozen.input]
    }
    if (await ports.tracking.pinQueue() !== true) throw new Error('Queued execution settings changed')
    if (!ports.gate.current(parsed.threadId, gate, parsed.kind === 'steer' ? parsed.expectedTurnId : undefined)) {
      throw new Error('Queue thread changed')
    }
    ports.desktopCalls.set(message.id, {
      queue: true,
      method: message.method,
      ...(parsed.kind === 'steer' ? { expectedTurnId: parsed.expectedTurnId } : {}),
    })
    ports.queueAbandonTokens?.set(message.id, abandonToken)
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
    ports.queueAbandonTokens?.delete(message.id)
    let releaseUncertain = false
    if (reserved) {
      const released = !attempted && authorized && abandonToken !== undefined
        ? await ports.controlCall('queue-abandon', { requestId: message.id, abandonToken }).catch(() => false)
        : false
      releaseUncertain = !attempted && authorizationStarted && !imageUnavailable && released !== true
      if (released !== true) await ports.controlCall('queue-complete', { requestId: message.id }).catch(() => undefined)
    }
    if (imageUnavailable) {
      await ports.reject('Queued image message was not sent.', 'CX-SEND-IMAGE')
      return true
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
