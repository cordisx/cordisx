declare global {
  var __cordisxPlatformMcpAppsRequestV1: ((payload: string) => void) | undefined
  var __cordisxPlatformMcpAppsReceiveV1: ((payload: string) => void) | undefined
}

export type BrowserMcpAppsOperation = 'resolve-tool-ui' | 'call-tool' | 'list-app-tools'

/** Browser-side Host binding client for the `platform-mcp-apps` renderer channel. */
export class BrowserPlatformMcpAppsBridge {
  private readonly pending = new Map<string, { resolve(value: unknown): void; timer: ReturnType<typeof setTimeout> }>()
  private closed = false

  private constructor(private readonly binding: (payload: string) => void) {
    globalThis.__cordisxPlatformMcpAppsReceiveV1 = this.receive
  }

  static connect(): BrowserPlatformMcpAppsBridge | undefined {
    const binding = globalThis.__cordisxPlatformMcpAppsRequestV1
    return typeof binding === 'function' && globalThis.__cordisxPlatformMcpAppsReceiveV1 === undefined
      ? new BrowserPlatformMcpAppsBridge(binding)
      : undefined
  }

  async run(
    operation: BrowserMcpAppsOperation,
    token: string,
    input: unknown,
  ): Promise<unknown> {
    if (this.closed || this.pending.size >= 64) return undefined
    const requestId = globalThis.crypto.randomUUID()
    if (this.pending.has(requestId)) return undefined
    return await new Promise<unknown>(resolve => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId)
        resolve(undefined)
      }, 20_000)
      this.pending.set(requestId, { resolve, timer })
      try {
        this.binding(JSON.stringify({ version: 1, requestId, token, operation, input }))
      } catch {
        clearTimeout(timer)
        this.pending.delete(requestId)
        resolve(undefined)
      }
    })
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
    if (globalThis.__cordisxPlatformMcpAppsReceiveV1 === this.receive) {
      globalThis.__cordisxPlatformMcpAppsReceiveV1 = undefined
    }
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.resolve(undefined)
    }
    this.pending.clear()
  }
}
