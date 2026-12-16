import { withLifecyclePollWindow } from './lifecycle-poll-window.js'
import type { ManagerRendererLifecycleReceipt } from './lifecycle-client.js'
import { classifyHttpDisconnect, readHttpErrorCode, type TerminalDisconnectReason } from './reconnect-classifier.js'

interface Client {
  readonly closed: boolean
  readonly quiesced?: boolean
  handle(command: unknown): Promise<ManagerRendererLifecycleReceipt>
  close(): Promise<void>
}

class PollTransportError extends Error {}
class PollBusyError extends PollTransportError {}
class PollReconnectRequiredError extends PollTransportError {}
class PollPeerEvictedError extends Error {}
class PollTerminalDisconnectError extends Error {
  constructor(readonly reason: TerminalDisconnectReason) {
    super(`renderer-poll-terminal:${reason}`)
  }
}

function waitBackoff(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('renderer-pump-closed'))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('renderer-pump-closed'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** A failure retires this renderer; the owner decides whether reconciliation is required. */
export function startManagerRendererLifecyclePump(input: {
  readonly window: Pick<Window, 'fetch'> & Partial<Pick<Window, 'navigator' | 'document'>>
  readonly sessionToken: string
  readonly resumeId?: string
  readonly client: Client
  readonly onFailure?: (
    reason?: 'poll-transport' | 'peer-evicted' | 'terminal',
    terminalReason?: TerminalDisconnectReason,
  ) => void
  /** When returning true, transport/session failure stops only the poll loop without disposing `client`. */
  readonly shouldPreserveClientOnFailure?: () => boolean
  /** Only an idle, admitted renderer may attempt owner-confirmed poll recovery. */
  readonly canRecoverPoll?: () => boolean
  /** Called only after the owner has accepted a successful quiescence receipt. */
  readonly onQuiesced?: () => void
  /** Skip `/api/renderer/poll` loop for static guest-readonly share tabs. */
  readonly skipPoll?: boolean
}): {
  readonly admitted: Promise<boolean>
  readonly stopped: Promise<void>
  close(): Promise<void>
  stopTransport(): void
} {
  if (!/^[a-f0-9]{64}$/u.test(input.sessionToken)) throw new Error('renderer-pump-session-invalid')
  if (input.resumeId !== undefined && !/^[a-f0-9]{64}$/u.test(input.resumeId)) {
    throw new Error('renderer-pump-session-invalid')
  }
  const controller = new AbortController()
  let closed = false
  let failureReported = false
  let closing: Promise<void> | undefined
  let hasAdmitted = false
  let nextSequence = 1
  let preserveClient = false
  const stopTransport = (): void => {
    if (closed) return
    preserveClient = true
    closed = true
    controller.abort()
  }
  const close = (): Promise<void> => {
    if (closing !== undefined) return closing
    closed = true
    controller.abort()
    closing = preserveClient ? Promise.resolve() : input.client.close()
    return closing
  }
  const fail = (
    reason?: 'poll-transport' | 'peer-evicted' | 'terminal',
    terminalReason?: TerminalDisconnectReason,
  ) => {
    if (closed) return
    if (reason !== 'terminal' && reason !== 'peer-evicted' && input.shouldPreserveClientOnFailure?.() === true) {
      preserveClient = true
    }
    if (!failureReported) {
      failureReported = true
      try {
        if (terminalReason === undefined) input.onFailure?.(reason)
        else input.onFailure?.(reason, terminalReason)
      } catch { /* one renderer notification cannot keep a broken session alive */ }
    }
    void close()
  }
  const post = async (
    path: '/api/renderer/poll' | '/api/renderer/poll-recover' | '/api/renderer/admit' | '/api/renderer/acknowledge',
    body: unknown,
  ) => {
    if (closed) throw new Error('renderer-pump-closed')
    const timeout = new AbortController()
    const timer = setTimeout(
      () => timeout.abort(),
      path === '/api/renderer/poll-recover' ? 40_000 : path === '/api/renderer/poll' ? 25_000 : 20_000,
    )
    try {
      const transportFailure = (error: unknown): never => {
        if (!closed && path === '/api/renderer/poll') {
          throw new PollTransportError('renderer-poll-transport', { cause: error })
        }
        throw error
      }
      const response = await input.window.fetch(path, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${input.sessionToken}`,
          ...(path === '/api/renderer/poll' && input.resumeId !== undefined
            ? { 'x-cordisx-resume-id': input.resumeId }
            : {}),
        },
        body: JSON.stringify(body),
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: AbortSignal.any([controller.signal, timeout.signal]),
      }).catch(transportFailure)
      // A proxy's gateway failure or transient backpressure is equivalent to a
      // retryable transport interruption, except when the live owner explicitly
      // evicted this renderer peer (`RENDERER_COMMANDS_UNAVAILABLE`, e.g. Desktop
      // seat loss/change).
      if (path === '/api/renderer/poll' && [429, 502, 503, 504].includes(response.status)) {
        const errorCode = response.status === 429 || response.status === 503
          ? await readHttpErrorCode(response)
          : undefined
        if (errorCode === 'RENDERER_BUSY') {
          throw new PollBusyError('renderer-poll-busy')
        }
        if (
          response.status === 503 && errorCode === 'RENDERER_COMMANDS_UNAVAILABLE'
          && input.shouldPreserveClientOnFailure !== undefined
        ) {
          throw new PollPeerEvictedError('renderer-peer-evicted')
        }
        transportFailure(
          new Error(response.status === 429 ? 'renderer-poll-rate-limited' : 'renderer-upstream-unavailable'),
        )
      }
      if (path === '/api/renderer/poll' && response.status === 409 && input.resumeId !== undefined) {
        const body = await response.text()
        if (body.length <= 1024) {
          try {
            const value = JSON.parse(body) as Record<string, unknown>
            if (Object.keys(value).length === 1 && value.error === 'RECONNECT_REQUIRED') {
              throw new PollReconnectRequiredError('renderer-reconnect-required')
            }
          } catch (error) {
            if (error instanceof PollTransportError) throw error
          }
        }
      }
      if (
        path === '/api/renderer/poll' && (response.status === 401 || response.status === 410 || response.status === 403)
      ) {
        const errorCode = await readHttpErrorCode(response)
        const classified = classifyHttpDisconnect(response.status, errorCode)
        if (classified.kind === 'terminal') {
          throw new PollTerminalDisconnectError(classified.reason)
        }
        if (response.status === 401 && input.shouldPreserveClientOnFailure?.() === true) {
          throw new PollReconnectRequiredError('renderer-session-expired')
        }
      }
      if (!response.ok || closed) throw new Error('renderer-pump-unavailable')
      if (timeout.signal.aborted) transportFailure(new Error('renderer-pump-timeout'))
      const content = await response.text().catch(transportFailure)
      if (content.length > 1_048_576 || closed) throw new Error('renderer-pump-invalid')
      if (timeout.signal.aborted) transportFailure(new Error('renderer-pump-timeout'))
      const result: unknown = JSON.parse(content)
      if (result === null || typeof result !== 'object' || Array.isArray(result)) {
        throw new Error('renderer-pump-invalid')
      }
      return result as Record<string, unknown>
    } finally {
      clearTimeout(timer)
    }
  }

  // The owner may need this poll to deliver synchronize before admission can
  // complete. Start the poll first and wait for both paths independently.
  const poll = () => {
    if (!Number.isSafeInteger(nextSequence) || nextSequence >= Number.MAX_SAFE_INTEGER) {
      throw new Error('renderer-poll-sequence-unavailable')
    }
    const sequence = nextSequence++
    const result = withLifecyclePollWindow(
      input.window,
      hasAdmitted,
      controller.signal,
      async timeoutMs => await post('/api/renderer/poll', { timeoutMs, pollSequence: sequence }),
    )
    return { sequence, result }
  }
  const canRecover = () => {
    try {
      return hasAdmitted && !closed && input.canRecoverPoll?.() === true
    } catch {
      return false
    }
  }
  const firstPoll = input.skipPoll === true ? undefined : poll()
  const admitted = post('/api/renderer/admit', {}).then(result => {
    if (closed || result.admitted !== true || Object.keys(result).length !== 1) {
      throw new Error('renderer-admission-unavailable')
    }
    hasAdmitted = true
    return true
  }).catch(() => {
    fail()
    return false
  })
  const stopped = input.skipPoll === true
    ? new Promise<void>(resolve => {
      if (closed || controller.signal.aborted) {
        resolve()
        return
      }
      controller.signal.addEventListener('abort', () => resolve(), { once: true })
    })
    : (async () => {
      let polling = firstPoll!
      let consecutiveRecoveries = 0
      let consecutiveBusy = 0
      try {
        while (!closed) {
          let result: Record<string, unknown>
          try {
            result = await polling.result
          } catch (error) {
            if (error instanceof PollBusyError && consecutiveBusy < 4 && !closed) {
              const delayMs = Math.min(100 * (2 ** consecutiveBusy), 1_000)
              consecutiveBusy++
              await waitBackoff(delayMs, controller.signal)
              if (!closed) {
                polling = poll()
                continue
              }
            }
            if (
              error instanceof PollTransportError && !(error instanceof PollReconnectRequiredError)
              && !(error instanceof PollBusyError)
              && consecutiveRecoveries === 0 && canRecover()
            ) {
              try {
                const recovery = await post('/api/renderer/poll-recover', { pollSequence: polling.sequence })
                if (recovery.recovered === true && Object.keys(recovery).length === 1 && canRecover()) {
                  consecutiveRecoveries++
                  polling = poll()
                  continue
                }
              } catch { /* A failed confirmation falls back to normal retirement. */ }
            }
            throw error
          }
          if (Object.keys(result).length !== 1 || !Object.hasOwn(result, 'command')) {
            throw new Error('renderer-pump-invalid')
          }
          consecutiveRecoveries = 0
          consecutiveBusy = 0
          if (result.command !== null) {
            const receipt = await input.client.handle(result.command)
            if (closed) return
            const acknowledged = await post('/api/renderer/acknowledge', { receipt })
            if (Object.keys(acknowledged).length !== 1 || acknowledged.accepted !== true || !receipt.ok) {
              throw new Error('renderer-pump-receipt-unavailable')
            }
            if (input.client.quiesced === true) {
              input.onQuiesced?.()
              return
            }
          }
          if (!closed) polling = poll()
        }
      } catch (error) {
        if (error instanceof PollTerminalDisconnectError) {
          fail('terminal', error.reason)
        } else if (error instanceof PollPeerEvictedError) {
          fail('peer-evicted')
        } else {
          fail(error instanceof PollTransportError ? 'poll-transport' : undefined)
        }
      } finally {
        await close()
      }
    })()
  return { admitted, stopped, close, stopTransport }
}
