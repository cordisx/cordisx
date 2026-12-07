import { executionSnapshot, prepareExecutionWrite } from './native-execution-write.mjs'

/** Release a prepared request only when it is known not to have reached native. */
export async function forwardWithExecutionLease(chatControl, writeNative, run) {
  let requestId, originalParams, preparedParams, tracked = false, dispatched = false, pinned = false
  const tracking = {
    async track(id, captureId, original, prepared) {
      try {
        chatControl.track(id, captureId)
      } catch (error) {
        await chatControl.abandonCapture(captureId).catch(() => undefined)
        throw error
      }
      requestId = id
      originalParams = executionSnapshot(original)
      preparedParams = executionSnapshot(prepared)
      tracked = typeof captureId === 'string'
    },
    async send(value, lease, sourceThreadId, beforeWrite, expectedRoute) {
      let message
      try {
        message = typeof value === 'string' ? JSON.parse(value) : value
      } catch { /* Preserve native non-JSON. */ }
      const latePreparation = tracked && !pinned
        && ['thread/start', 'thread/resume', 'turn/start'].includes(message?.method)
        && typeof chatControl.prepare === 'function' && typeof chatControl.pinQueue === 'function'
      let rejectedBeforeWrite = false
      try {
        dispatched = true
        const guard = async () => {
          try {
            if (beforeWrite && !await beforeWrite()) return false
            if (latePreparation) {
              pinned = await prepareExecutionWrite(chatControl, requestId, message, originalParams, preparedParams)
            }
            return true
          } catch (error) {
            rejectedBeforeWrite = true
            throw error
          }
        }
        if (beforeWrite?.atDispatch) guard.atDispatch = beforeWrite.atDispatch
        return await writeNative(latePreparation ? message : value, lease, sourceThreadId, guard, expectedRoute)
      } catch (error) {
        if (rejectedBeforeWrite || error?.nativeNotWritten || error?.code === 'DELEGATED_SEND_NOT_WRITTEN') {
          dispatched = false
        }
        if (rejectedBeforeWrite) {
          error.code = error.message === 'EXECUTION_STATE_UNCONFIRMED'
            ? 'EXECUTION_STATE_UNCONFIRMED_NOT_WRITTEN'
            : 'EXECUTION_SETTINGS_NOT_WRITTEN'
        }
        throw error
      } finally {
        if (latePreparation && pinned) {
          await chatControl.unpinQueue(requestId)
          pinned = false
        }
      }
    },
    async pinQueue() {
      pinned = !tracked || await chatControl.pinQueue(requestId)
      return pinned
    },
    async unpinQueue() {
      if (tracked) await chatControl.unpinQueue(requestId)
      pinned = false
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
      (value, lease, sourceThreadId, beforeWrite, expectedRoute) =>
        write(stream, value, lease, sourceThreadId, beforeWrite, expectedRoute),
      tracking => run(line, tracking),
    )
}
