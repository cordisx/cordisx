import { executionSnapshot, prepareExecutionWrite } from './native-execution-write.mjs'

/** Apply the same final-write execution fence to internal native requests as Desktop requests. */
export async function callNativeWithExecution(
  input,
  method,
  params,
  logicalLease,
  reserveDestination,
  sourceThreadId,
  beforeWrite,
) {
  const original = executionSnapshot(params)
  const prepared = await input.chatControl.prepare(method, params)
  let dispatched = false, pinned = false, tracked = false, writeSettled = false, deferredCleanup = false
  let requestId, trackingId, handle, reservation
  const cleanupTracked = async () => {
    if (!tracked) return
    if (dispatched) await input.chatControl.uncertain(trackingId).catch(() => undefined)
    else await input.chatControl.abandon(trackingId).catch(() => undefined)
    tracked = false
  }
  try {
    params = input.stripOptions(prepared.params)
    const previous = executionSnapshot(params)
    await input.contextCapture?.invalidate(method, params)
    const preflight = await input.contextCapture?.prepare(method, params)
    const result = await input.call(
      input.stream(),
      input.calls,
      { method, params },
      30_000,
      id => {
        if (reserveDestination) {
          if (!input.fence.owns(sourceThreadId, logicalLease)) throw new Error('Native source lease lost')
          reservation = input.reservations.register(id)
        }
        requestId = id
        handle = input.contextCapture?.bind(preflight, id, params)
        if (typeof prepared.captureId === 'string') {
          trackingId = `bridge-execution:${id}`
          input.chatControl.track(trackingId, prepared.captureId)
          tracked = true
        }
        dispatched = true
      },
      logicalLease,
      reserveDestination ? sourceThreadId : undefined,
      async frame => {
        if (tracked) {
          pinned = await prepareExecutionWrite(input.chatControl, trackingId, frame, original, previous)
          params = frame.params
        }
        return beforeWrite ? await beforeWrite() : true
      },
      async error => {
        if (error?.nativeNotWritten) dispatched = false
        try {
          if (pinned) await input.chatControl.unpinQueue(trackingId)
        } finally {
          pinned = false
          writeSettled = true
          if (deferredCleanup) await cleanupTracked()
        }
      },
    )
    await input.contextCapture?.finish(handle, requestId, params, result)
    if (tracked) {
      await input.chatControl.completeTracked(trackingId, true, result)
      tracked = false
    } else await input.chatControl.complete(prepared.captureId, true, result)
    if (reserveDestination && !reservation?.lease) throw new Error('Native destination reservation unavailable')
    return reserveDestination ? { result, destinationLease: reservation.lease } : result
  } catch (error) {
    if (tracked) {
      if (dispatched && !writeSettled) deferredCleanup = true
      else await cleanupTracked()
    } else if (dispatched) await input.chatControl.uncertainCapture(prepared.captureId).catch(() => undefined)
    else await input.chatControl.abandonCapture(prepared.captureId).catch(() => undefined)
    throw error
  }
}
