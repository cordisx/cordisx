/** Release a prepared request only when it is known not to have reached native. */
export async function forwardWithExecutionLease(chatControl, writeNative, run) {
  let requestId, tracked = false, dispatched = false
  const tracking = {
    async track(id, captureId) {
      try {
        chatControl.track(id, captureId)
      } catch (error) {
        await chatControl.abandonCapture(captureId).catch(() => undefined)
        throw error
      }
      requestId = id
      tracked = typeof captureId === 'string'
    },
    send(value, lease, sourceThreadId, beforeWrite) {
      dispatched = true
      return writeNative(value, lease, sourceThreadId, beforeWrite)
    },
    async pinQueue() {
      return !tracked || await chatControl.pinQueue(requestId)
    },
    async unpinQueue() {
      if (tracked) await chatControl.unpinQueue(requestId)
    },
    async uncertain() {
      if (tracked && dispatched) {
        tracked = false
        await chatControl.uncertain(requestId).catch(() => undefined)
      }
    },
  }
  try {
    return await run(tracking)
  } catch (error) {
    await tracking.uncertain()
    throw error
  } finally {
    if (tracked && !dispatched) await chatControl.abandon(requestId).catch(() => undefined)
  }
}

export function createNativeExecutionForward(chatControl, stream, write, run) {
  return line =>
    forwardWithExecutionLease(
      chatControl,
      (value, lease, sourceThreadId, beforeWrite) => write(stream, value, lease, sourceThreadId, beforeWrite),
      tracking => run(line, tracking),
    )
}
