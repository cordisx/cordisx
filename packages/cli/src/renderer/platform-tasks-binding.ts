import type { CordisXPlatformResult, CordisXSessionPage, CordisXTasksListInput } from '../contracts.js'

declare global {
  var __cordisxPlatformTasksRequestV1: ((payload: string) => void) | undefined
  var __cordisxPlatformTasksReceiveV1: ((payload: string) => void) | undefined
}

/** The plugin principal token stays inside Host-owned bindings. */
export class BrowserPlatformTasksBridge {
  private readonly pending = new Map<string, { resolve(value: unknown): void; timer: ReturnType<typeof setTimeout> }>()
  private closed = false

  private constructor(private readonly binding: (payload: string) => void) {
    globalThis.__cordisxPlatformTasksReceiveV1 = this.receive
  }

  static connect(): BrowserPlatformTasksBridge | undefined {
    const binding = globalThis.__cordisxPlatformTasksRequestV1
    return typeof binding === 'function' && globalThis.__cordisxPlatformTasksReceiveV1 === undefined
      ? new BrowserPlatformTasksBridge(binding)
      : undefined
  }

  async list(
    token: string,
    authorizationRequestId: string,
    input: CordisXTasksListInput,
  ): Promise<CordisXPlatformResult<CordisXSessionPage>> {
    return await this.run('list', token, authorizationRequestId, input)
  }

  async run<Value>(
    operation:
      | 'continuation-preview'
      | 'continuation-start'
      | 'continuation-reconcile'
      | 'models'
      | 'runtime-targets'
      | 'list'
      | 'read'
      | 'create'
      | 'control-task'
      | 'submit'
      | 'control-turn',
    token: string,
    authorizationRequestId: string,
    input: unknown,
  ): Promise<CordisXPlatformResult<Value>> {
    const unavailable = operation === 'create' || operation === 'control-task' || operation === 'submit'
        || operation === 'control-turn' || operation === 'continuation-start'
      ? {
        ok: false as const,
        error: {
          code: 'adapter-failure' as const,
          message: 'The service could not confirm whether the task operation completed.',
          retryable: false,
        },
      }
      : { ok: false as const, error: { code: 'adapter-unavailable' as const, message: 'Service task unavailable' } }
    if (this.closed || this.pending.size >= 64) return unavailable
    const requestId = globalThis.crypto.randomUUID()
    if (this.pending.has(requestId)) return unavailable
    const timeoutMs = operation === 'continuation-start'
      ? 45_000
      : operation === 'list'
      ? 35_000
      : operation === 'runtime-targets'
      ? 30_000
      : 15_000
    const result = await new Promise<unknown>(resolve => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId)
        resolve(undefined)
      }, timeoutMs)
      this.pending.set(requestId, { resolve, timer })
      try {
        this.binding(JSON.stringify({ version: 1, requestId, token, authorizationRequestId, operation, input }))
      } catch {
        clearTimeout(timer)
        this.pending.delete(requestId)
        resolve(undefined)
      }
    })
    if (!result || typeof result !== 'object' || !('ok' in result)) return unavailable
    return result as CordisXPlatformResult<Value>
  }

  private readonly receive = (payload: string): void => {
    try {
      const response = JSON.parse(payload) as { requestId?: unknown; ok?: unknown; value?: unknown }
      if (typeof response.requestId !== 'string') return
      const pending = this.pending.get(response.requestId)
      if (!pending) return
      this.pending.delete(response.requestId)
      clearTimeout(pending.timer)
      pending.resolve(response.ok === true ? response.value : undefined)
    } catch { /* A malformed response cannot grant access. */ }
  }

  dispose(): void {
    this.closed = true
    if (globalThis.__cordisxPlatformTasksReceiveV1 === this.receive) {
      globalThis.__cordisxPlatformTasksReceiveV1 = undefined
    }
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.resolve(undefined)
    }
    this.pending.clear()
  }
}
