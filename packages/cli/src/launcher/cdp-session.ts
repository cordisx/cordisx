import { bindDiagnostic, diagnosticId, diagnosticRef } from '../diagnostics/context.js'
import WebSocket from 'ws'

export const CDP_REQUEST_TIMEOUT_MS = 5_000
const MAX_RENDERER_DIAGNOSTIC_BYTES = 8_192

export class CdpInstallationAbortedError extends Error {}

export class CdpConnectionClosedError extends Error {}

export class CdpHandshakeError extends Error {
  constructor(readonly statusCode: number | undefined) {
    super(`Unexpected server response: ${String(statusCode)}`)
    this.name = 'CdpHandshakeError'
  }
}

/** An explicit notification or independent browser target evidence establishes retirement. */
export class CdpTargetClosedError extends CdpConnectionClosedError {
  constructor() {
    super('CDP target closed')
    this.name = 'CdpTargetClosedError'
  }
}

export function cdpInstallationAborted(): CdpInstallationAbortedError {
  return new CdpInstallationAbortedError('CordisX CDP installation aborted')
}

export async function abortable<Value>(promise: Promise<Value>, signal?: AbortSignal): Promise<Value> {
  if (signal === undefined) return await promise
  if (signal.aborted) throw cdpInstallationAborted()
  return await new Promise<Value>((resolve, reject) => {
    const onAbort = (): void => reject(cdpInstallationAborted())
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

export interface CdpTarget {
  readonly id: string
  readonly type: string
  readonly title: string
  readonly url: string
  readonly webSocketDebuggerUrl?: string
}

interface CdpResponse {
  readonly id?: number
  readonly result?: Record<string, unknown>
  readonly error?: { readonly code: number; readonly message: string }
  readonly method?: string
  readonly params?: Record<string, unknown>
}

export class CdpSession {
  private readonly emitDiagnostic = bindDiagnostic()
  private readonly connectionRef = diagnosticId()
  private nextId = 1
  private closed = false
  private targetClosed = false
  private targetCrashed = false
  private responseTimedOut = false
  private readonly closeListeners = new Set<() => void>()
  private readonly pending = new Map<number, {
    readonly resolve: (value: Record<string, unknown>) => void
    readonly reject: (error: Error) => void
  }>()
  private readonly eventListeners = new Map<string, Set<(params: Record<string, unknown>) => void>>()

  private constructor(
    private readonly socket: WebSocket,
    private readonly url: string,
    private readonly endpoint: { resourceRef: string; debugPort: number | undefined },
  ) {
    this.emitDiagnostic({ event: 'cdp-connected', requestRef: this.connectionRef, ...endpoint })
    socket.on('message', (data) => {
      const message = JSON.parse(data.toString()) as CdpResponse
      if (message.method !== undefined) {
        if (message.method === 'Inspector.targetCrashed') this.targetCrashed = true
        if (message.method === 'Inspector.detached' && message.params?.reason === 'target_closed') {
          this.targetClosed = true
          this.emitDiagnostic({
            event: 'cdp-target-closed',
            requestRef: this.connectionRef,
            ...this.endpoint,
            count: this.pending.size,
          })
          this.finishClose(new CdpTargetClosedError())
        }
        for (const listener of this.eventListeners.get(message.method) ?? []) listener(message.params ?? {})
      }
      if (message.id === undefined) return
      const callback = this.pending.get(message.id)
      if (callback === undefined) return
      this.responseTimedOut = false
      this.pending.delete(message.id)
      if (message.error !== undefined) callback.reject(new Error(`CDP ${message.error.code}: ${message.error.message}`))
      else callback.resolve(message.result ?? {})
    })
    socket.on('close', () => {
      this.emitDiagnostic({
        event: 'cdp-connection-closed',
        requestRef: this.connectionRef,
        ...this.endpoint,
        count: this.pending.size,
      })
      this.finishClose(
        this.targetClosed ? new CdpTargetClosedError() : new CdpConnectionClosedError('CDP connection closed'),
      )
    })
  }

  private finishClose(error: CdpConnectionClosedError): void {
    this.closed = true
    for (const callback of this.pending.values()) callback.reject(error)
    this.pending.clear()
    for (const listener of [...this.closeListeners]) {
      try {
        listener()
      } catch { /* Transport observers cannot affect socket cleanup. */ }
    }
    this.closeListeners.clear()
  }

  static async connect(url: string): Promise<CdpSession> {
    const emit = bindDiagnostic()
    const address = new URL(url)
    const endpoint = {
      resourceRef: diagnosticRef(address.pathname.split('/').at(-1) ?? ''),
      debugPort: address.port ? Number(address.port) : undefined,
    }
    const socket = new WebSocket(url, { handshakeTimeout: 5_000 })
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve)
      socket.once('error', reject)
      socket.once('unexpected-response', (_request, response) => {
        // Inspect no headers or body. This is the existing handshake, not another connection.
        emit({ event: 'cdp-handshake-failed', phase: 'connect', ...endpoint, statusCode: response.statusCode })
        response.resume()
        reject(new CdpHandshakeError(response.statusCode))
        socket.terminate()
      })
    })
    return new CdpSession(socket, url, endpoint)
  }

  /** Reopen only the previously owned target for cleanup; never replay pending commands. */
  async reconnectForCleanup(targetId: string): Promise<CdpSession> {
    if (!this.isClosed()) throw new Error('CDP cleanup reconnection requires a closed session')
    if (this.pending.size > 0) throw new Error('CDP closing requests have not settled')
    const session = await CdpSession.connect(this.url)
    try {
      const result = await session.send('Target.getTargetInfo')
      const info = result.targetInfo as { targetId?: unknown } | undefined
      if (info?.targetId !== targetId) throw new Error('CDP cleanup target identity changed')
      return session
    } catch (error) {
      session.close()
      throw error
    }
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = CDP_REQUEST_TIMEOUT_MS,
  ): Promise<Record<string, unknown>> {
    if (this.targetClosed) return Promise.reject(new CdpTargetClosedError())
    if (this.closed || this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new CdpConnectionClosedError('CDP connection is closed'))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        this.responseTimedOut = true
        this.emitDiagnostic({
          event: 'cdp-request-deadline',
          requestRef: this.connectionRef,
          ...this.endpoint,
          method,
          timeoutMs,
        })
        reject(new Error(`CDP request timed out: ${method}`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: value => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: error => {
          clearTimeout(timer)
          reject(error)
        },
      })
      this.socket.send(JSON.stringify({ id, method, params }), (error) => {
        // ws may pass null on success even though its TypeScript callback uses undefined.
        if (error == null) return
        this.pending.delete(id)
        clearTimeout(timer)
        reject(this.targetClosed ? new CdpTargetClosedError() : error)
      })
    })
  }

  onEvent(method: string, listener: (params: Record<string, unknown>) => void): () => void {
    const listeners = this.eventListeners.get(method) ?? new Set()
    listeners.add(listener)
    this.eventListeners.set(method, listeners)
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0) this.eventListeners.delete(method)
    }
  }

  onClose(listener: () => void): () => void {
    if (this.isClosed()) listener()
    else this.closeListeners.add(listener)
    return () => this.closeListeners.delete(listener)
  }

  close(): void {
    this.closed = true
    this.socket.close()
  }

  isClosed(): boolean {
    return this.closed || this.socket.readyState !== WebSocket.OPEN
  }

  isTargetClosed(): boolean {
    return this.targetClosed && !this.targetCrashed
  }

  isTargetCrashed(): boolean {
    return this.targetCrashed
  }

  /** Used only after independent browser evidence identifies this exact disconnected target. */
  confirmTargetRetirement(targetId: string): void {
    if (new URL(this.url).pathname.split('/').at(-1) !== targetId) {
      throw new Error('CDP retirement target identity changed')
    }
    if (!this.isClosed() || this.targetCrashed || this.targetClosed) return
    this.targetClosed = true
    this.emitDiagnostic({
      event: 'cdp-target-closed',
      phase: 'browser-confirmation',
      requestRef: this.connectionRef,
      ...this.endpoint,
    })
  }

  confirmTargetCrash(targetId: string): void {
    if (new URL(this.url).pathname.split('/').at(-1) !== targetId) throw new Error('CDP crash target identity changed')
    this.targetCrashed = true
  }

  /** A slow operation alone cannot retire a socket; confirm it with two independent read-only probes. */
  async isResponsive(): Promise<boolean> {
    if (this.isClosed()) return false
    if (!this.responseTimedOut) return true
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await this.send('Runtime.evaluate', { expression: 'true', returnByValue: true }, 2_500)
        return true
      } catch {
        if (this.isClosed()) return false
        // Any matched response, including a protocol rejection, proves the transport still answers.
        if (!this.responseTimedOut) return true
      }
    }
    this.emitDiagnostic({ event: 'cdp-connection-unresponsive', requestRef: this.connectionRef, ...this.endpoint })
    await new Promise<void>(resolve => {
      this.onClose(resolve)
      this.socket.terminate()
    })
    return false
  }
}

/** Chromium may already have removed a future script owned by a disconnected session. */
export async function removeCdpFutureScript(
  session: CdpSession,
  identifier: string,
  originalSession = session,
): Promise<void> {
  try {
    await session.send('Page.removeScriptToEvaluateOnNewDocument', { identifier })
  } catch (error) {
    if (
      session !== originalSession && originalSession.isClosed()
      && error instanceof Error && error.message === 'CDP -32000: Script not found'
    ) return
    throw error
  }
}

export async function evaluateRuntimeOperation<Value = void>(
  session: CdpSession,
  expression: string,
  timeoutMs = CDP_REQUEST_TIMEOUT_MS,
): Promise<Value> {
  const response = await session.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    allowUnsafeEvalBlockedByCSP: true,
  }, timeoutMs)
  const exception = runtimeEvaluationException(response)
  if (exception !== undefined) throw new Error(`renderer lifecycle evaluation failed: ${exception}`)
  const value = (response.result as { value?: unknown } | undefined)?.value as {
    ok?: unknown
    error?: unknown
    result?: Value
  } | undefined
  if (value?.ok !== true) {
    throw new Error(
      typeof value?.error === 'string'
        ? value.error.slice(0, MAX_RENDERER_DIAGNOSTIC_BYTES)
        : 'renderer lifecycle operation returned ok=false without an error',
    )
  }
  return value.result as Value
}

/** Preserve a bounded renderer exception for launcher diagnostics. */
export function runtimeEvaluationException(response: Record<string, unknown>): string | undefined {
  const details = response.exceptionDetails
  if (details === undefined) return undefined
  if (details === null || typeof details !== 'object') {
    return String(details).slice(0, MAX_RENDERER_DIAGNOSTIC_BYTES)
  }
  const record = details as {
    readonly text?: unknown
    readonly lineNumber?: unknown
    readonly columnNumber?: unknown
    readonly exception?: { readonly description?: unknown }
  }
  const description = typeof record.exception?.description === 'string'
    ? record.exception.description
    : typeof record.text === 'string'
    ? record.text
    : 'unknown Runtime.evaluate exception'
  const line = typeof record.lineNumber === 'number' ? record.lineNumber + 1 : undefined
  const column = typeof record.columnNumber === 'number' ? record.columnNumber + 1 : undefined
  const location = line === undefined ? '' : ` (line ${line}${column === undefined ? '' : `, column ${column}`})`
  return `${description}${location}`.slice(0, MAX_RENDERER_DIAGNOSTIC_BYTES)
}
