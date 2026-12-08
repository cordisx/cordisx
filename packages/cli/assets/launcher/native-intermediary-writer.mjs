import { randomBytes } from 'node:crypto'

const guardedTurns = new Set(['turn/start', 'turn/steer', 'turn/addUserMessage'])
const blocked = () => Object.assign(new Error('Native continuation pending'), { code: 'CONTINUATION_PENDING' })

/** Serialize a checkpoint authorization with the owning profile until its native write completes. */
export function createNativeIntermediaryWriter(input) {
  return async (stream, value, logicalLease, logicalSourceThreadId, beforeWrite, expectedRoute) => {
    if (stream.destroyed) throw Object.assign(new Error('Native transport is closed'), { nativeNotWritten: true })
    const native = stream === input.nativeStream()
    let message, handoffLease, route, entered = false, writing = false
    try {
      if (native) {
        try {
          message = typeof value === 'string' ? JSON.parse(value) : value
        } catch {}
        if (message?.method === 'initialize') input.initializing(message)
        if (message) {
          if (guardedTurns.has(message.method) && typeof message.params?.threadId === 'string') {
            route = expectedRoute ?? input.captureNativeRoute?.(message.params.threadId)
          }
          if (input.queueGate && !input.queueGate.permits(message, logicalLease, logicalSourceThreadId)) throw blocked()
          input.fence.enter(message, logicalLease, logicalSourceThreadId)
          entered = true
        }
        if (
          input.handoffEnabled() && guardedTurns.has(message?.method) && typeof message.params?.threadId === 'string'
        ) {
          const request = { method: message.method, threadId: message.params.threadId }
          let status
          try {
            status = await input.controlCall('logical-handoff-status', request)
          } catch {
            throw blocked()
          }
          if (status?.state !== 'clear') {
            if (
              status?.state !== 'pending' || typeof status.marker !== 'string' || typeof status.handoff !== 'string'
              || typeof status.digest !== 'string' || !Array.isArray(message.params.input)
              || !message.params.input.some(item =>
                item && typeof item.text === 'string'
                && item.text.includes(status.marker) && item.text.includes(status.handoff)
              )
            ) throw blocked()
            let approval
            handoffLease = randomBytes(24).toString('hex')
            try {
              approval = await input.controlCall('logical-handoff-authorize', {
                ...request,
                marker: status.marker,
                digest: status.digest,
                guardId: handoffLease,
              })
            } catch {
              throw blocked()
            }
            if (approval?.state !== 'authorized' || approval.lease !== handoffLease) throw blocked()
          }
        }
        if (beforeWrite && !await beforeWrite()) {
          throw Object.assign(new Error('Delegated Send admission expired before dispatch'), {
            code: 'DELEGATED_SEND_NOT_WRITTEN',
          })
        }
        if (message && !((route || beforeWrite?.active || beforeWrite?.atDispatch) && input.writeBoundNative)) {
          input.issued(message)
        }
      } else if (stream === input.desktopStream && input.rejected) {
        try {
          if (value && typeof value === 'object' && value.error) input.rejected(value)
        } catch { /* Diagnostic observation never changes the native write. */ }
      }
      await new Promise((resolve, reject) => {
        writing = true
        const frame = `${typeof value === 'string' ? value : JSON.stringify(value)}\n`
        const complete = error => error ? reject(error) : resolve()
        if (native && (route || beforeWrite?.active || beforeWrite?.atDispatch) && input.writeBoundNative) {
          input.writeBoundNative(
            frame,
            route,
            beforeWrite?.active,
            beforeWrite?.atDispatch,
            () => input.issued(message),
            complete,
          )
        } else stream.write(frame, complete)
      })
    } catch (error) {
      // A guard failure occurred before the native stream saw the request.
      if (native && !writing && error && typeof error === 'object') error.nativeNotWritten = true
      if (native && entered && (!writing || error?.nativeNotWritten) && message?.id !== undefined) {
        input.fence.complete({ id: message.id, error: { code: -32000 } })
      }
      throw error
    } finally {
      if (handoffLease) {
        await input.controlCall('logical-handoff-release', { lease: handoffLease }).catch(() => undefined)
      }
    }
  }
}
