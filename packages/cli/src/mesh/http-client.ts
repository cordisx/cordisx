import type { MeshAuth } from './auth.js'
import type { MeshEndpoint, MeshHttpMethod, MeshNodeDescriptor, MeshPrincipalAssertion } from './protocol-v1.js'

export interface MeshHttpResponse<T = unknown> {
  readonly ok: boolean
  readonly status: number
  readonly data?: T
  readonly errorCode?: string
  readonly errorMessage?: string
}

export interface MeshRawHttpResponse {
  readonly ok: boolean
  readonly status: number
  readonly contentType: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: Uint8Array
  readonly errorMessage?: string
}

export interface MeshSseFrame {
  readonly event: string
  readonly id?: string
  readonly data: string
}

export interface MeshSseSubscription {
  close(): void
  readonly closed: Promise<void>
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

function selectOrderedEndpointUrls(endpoints: readonly MeshEndpoint[]): readonly string[] {
  return [...endpoints]
    .filter(ep => ep.url.startsWith('http://') || ep.url.startsWith('https://'))
    .sort((a, b) => a.priority - b.priority)
    .map(ep => ep.url.replace(/\/+$/u, ''))
}

/**
 * Mutual-Ed25519 HTTP + SSE client for Peer-to-Peer `/mesh/v1/*` communication.
 * Tracks active requests/streams per peer so `dropPeerConnections(nodeId)` immediately
 * terminates all in-flight RPCs and live SSE streams on peer revocation.
 */
export class MeshPeerHttpClient {
  private readonly activeControllers = new Map<string, Set<AbortController>>()
  private readonly preferredEndpoints = new Map<string, { readonly url: string; readonly expiresAt: number }>()
  private readonly fetchImpl: FetchLike
  private closed = false

  constructor(
    private readonly getAuth: () => MeshAuth | undefined,
    options: { readonly fetch?: FetchLike } = {},
  ) {
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis)
  }

  private trackController(nodeId: string, controller: AbortController): () => void {
    let set = this.activeControllers.get(nodeId)
    if (!set) {
      set = new Set()
      this.activeControllers.set(nodeId, set)
    }
    set.add(controller)
    return () => {
      const current = this.activeControllers.get(nodeId)
      if (current) {
        current.delete(controller)
        if (current.size === 0) this.activeControllers.delete(nodeId)
      }
    }
  }

  dropPeerConnections(nodeId: string): void {
    this.preferredEndpoints.delete(nodeId)
    const set = this.activeControllers.get(nodeId)
    if (!set) return
    this.activeControllers.delete(nodeId)
    for (const controller of set) {
      controller.abort()
    }
  }

  close(): void {
    this.closed = true
    this.preferredEndpoints.clear()
    for (const [nodeId] of [...this.activeControllers]) {
      this.dropPeerConnections(nodeId)
    }
  }

  async requestUnsignedJson<T = unknown>(input: {
    readonly endpointUrls: readonly string[]
    readonly targetNodeId?: string
    readonly method: MeshHttpMethod
    readonly pathAndQuery: string
    readonly body?: unknown
    readonly timeoutMs?: number
  }): Promise<MeshHttpResponse<T>> {
    if (this.closed) {
      return { ok: false, status: 503, errorCode: 'CLIENT_CLOSED', errorMessage: 'Mesh HTTP client is closed' }
    }
    const urls = input.endpointUrls
      .filter(u => u.startsWith('http://') || u.startsWith('https://'))
      .map(u => u.replace(/\/+$/u, ''))
    if (urls.length === 0) {
      return { ok: false, status: 503, errorCode: 'NO_HTTP_ENDPOINT', errorMessage: 'No reachable HTTP endpoint' }
    }
    const bodyText = input.body !== undefined ? JSON.stringify(input.body) : undefined
    const timeoutMs = input.timeoutMs ?? 8_000
    const deadline = Date.now() + timeoutMs
    let lastError = 'Peer unreachable'

    for (const baseUrl of urls) {
      const remainingMs = deadline - Date.now()
      if (remainingMs <= 0) break
      const controller = new AbortController()
      const untrack = input.targetNodeId ? this.trackController(input.targetNodeId, controller) : () => {}
      const timer = setTimeout(() => controller.abort(), remainingMs)
      timer.unref?.()
      try {
        const res = await this.fetchImpl(`${baseUrl}${input.pathAndQuery}`, {
          method: input.method,
          headers: {
            accept: 'application/json',
            ...(bodyText !== undefined ? { 'content-type': 'application/json; charset=utf-8' } : {}),
          },
          ...(bodyText !== undefined ? { body: bodyText } : {}),
          signal: controller.signal,
        })
        const rawText = await res.text()
        let parsed: Record<string, unknown> | undefined
        if (rawText) {
          try {
            parsed = JSON.parse(rawText) as Record<string, unknown>
          } catch {
            parsed = undefined
          }
        }
        if (res.ok) {
          return { ok: true, status: res.status, data: parsed as T }
        }
        return {
          ok: false,
          status: res.status,
          ...(typeof parsed?.error === 'string' ? { errorCode: parsed.error } : {}),
          errorMessage: typeof parsed?.message === 'string'
            ? parsed.message
            : typeof parsed?.reason === 'string'
            ? parsed.reason
            : `HTTP ${res.status}`,
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
      } finally {
        clearTimeout(timer)
        untrack()
      }
    }
    return { ok: false, status: 503, errorCode: 'PEER_UNREACHABLE', errorMessage: lastError }
  }

  async requestPeerJson<T = unknown>(input: {
    readonly peer: Pick<MeshNodeDescriptor, 'nodeId' | 'endpoints'>
    readonly method: MeshHttpMethod
    readonly pathAndQuery: string
    readonly body?: unknown
    readonly principalAssertion?: MeshPrincipalAssertion
    readonly authOverride?: MeshAuth
    readonly timeoutMs?: number
    readonly customHeaders?: Readonly<Record<string, string>>
  }): Promise<MeshHttpResponse<T>> {
    if (this.closed) {
      return { ok: false, status: 503, errorCode: 'CLIENT_CLOSED', errorMessage: 'Mesh HTTP client is closed' }
    }
    const auth = input.authOverride ?? this.getAuth()
    if (!auth) {
      return { ok: false, status: 503, errorCode: 'MESH_UNINITIALIZED', errorMessage: 'Mesh auth is not initialized' }
    }
    const orderedUrls = selectOrderedEndpointUrls(input.peer.endpoints)
    if (orderedUrls.length === 0) {
      return {
        ok: false,
        status: 503,
        errorCode: 'NO_HTTP_ENDPOINT',
        errorMessage: `Peer ${input.peer.nodeId} has no HTTP/HTTPS endpoints`,
      }
    }
    const preferred = this.preferredEndpoints.get(input.peer.nodeId)
    const urls = preferred && preferred.expiresAt > Date.now() && orderedUrls.includes(preferred.url)
      ? [preferred.url, ...orderedUrls.filter(u => u !== preferred.url)]
      : orderedUrls
    const bodyText = input.body !== undefined ? JSON.stringify(input.body) : undefined
    const timeoutMs = input.timeoutMs ?? 5_000
    const deadline = Date.now() + timeoutMs
    let lastError = 'Peer unreachable'

    for (let idx = 0; idx < urls.length; idx += 1) {
      const baseUrl = urls[idx]!
      const remainingMs = deadline - Date.now()
      if (remainingMs <= 0) break
      const attemptTimeoutMs = idx < urls.length - 1 && urls.length > 1
        ? Math.min(remainingMs, Math.max(1_500, Math.floor(timeoutMs / urls.length)))
        : remainingMs
      const signedHeaders = auth.signHttpRequest({
        method: input.method,
        pathAndQuery: input.pathAndQuery,
        ...(bodyText !== undefined ? { body: bodyText } : {}),
        ...(input.principalAssertion ? { principalAssertion: input.principalAssertion } : {}),
      })
      const controller = new AbortController()
      const untrack = this.trackController(input.peer.nodeId, controller)
      const timer = setTimeout(() => controller.abort(), attemptTimeoutMs)
      timer.unref?.()
      try {
        const res = await this.fetchImpl(`${baseUrl}${input.pathAndQuery}`, {
          method: input.method,
          headers: {
            accept: 'application/json',
            ...(bodyText !== undefined ? { 'content-type': 'application/json; charset=utf-8' } : {}),
            ...signedHeaders,
            ...(input.customHeaders ?? {}),
          },
          ...(bodyText !== undefined ? { body: bodyText } : {}),
          signal: controller.signal,
        })
        const rawText = await res.text()
        this.preferredEndpoints.set(input.peer.nodeId, { url: baseUrl, expiresAt: Date.now() + 5 * 60_000 })
        let parsed: Record<string, unknown> | undefined
        if (rawText) {
          try {
            parsed = JSON.parse(rawText) as Record<string, unknown>
          } catch {
            parsed = undefined
          }
        }
        if (res.ok) {
          return { ok: true, status: res.status, data: parsed as T }
        }
        return {
          ok: false,
          status: res.status,
          ...(typeof parsed?.error === 'string' ? { errorCode: parsed.error } : {}),
          errorMessage: typeof parsed?.message === 'string'
            ? parsed.message
            : typeof parsed?.reason === 'string'
            ? parsed.reason
            : `HTTP ${res.status}`,
        }
      } catch (error) {
        if (this.preferredEndpoints.get(input.peer.nodeId)?.url === baseUrl) {
          this.preferredEndpoints.delete(input.peer.nodeId)
        }
        lastError = error instanceof Error ? error.message : String(error)
      } finally {
        clearTimeout(timer)
        untrack()
      }
    }

    return { ok: false, status: 503, errorCode: 'PEER_UNREACHABLE', errorMessage: lastError }
  }

  /**
   * Forward an arbitrary signed HTTP request (e.g. OpenAI/Responses model proxy payload)
   * over mutual-Ed25519 Mesh HTTP transport and return raw bytes + safe headers.
   */
  async requestPeerRaw(input: {
    readonly peer: Pick<MeshNodeDescriptor, 'nodeId' | 'endpoints'>
    readonly method: MeshHttpMethod
    readonly pathAndQuery: string
    readonly rawBody?: Uint8Array
    readonly contentType?: string
    readonly principalAssertion?: MeshPrincipalAssertion
    readonly authOverride?: MeshAuth
    readonly timeoutMs?: number
    readonly customHeaders?: Readonly<Record<string, string>>
  }): Promise<MeshRawHttpResponse> {
    if (this.closed) {
      return {
        ok: false,
        status: 503,
        contentType: 'application/json; charset=utf-8',
        headers: {},
        body: Buffer.from(JSON.stringify({ ok: false, error: 'CLIENT_CLOSED' }), 'utf8'),
        errorMessage: 'Mesh HTTP client is closed',
      }
    }
    const auth = input.authOverride ?? this.getAuth()
    if (!auth) {
      return {
        ok: false,
        status: 503,
        contentType: 'application/json; charset=utf-8',
        headers: {},
        body: Buffer.from(JSON.stringify({ ok: false, error: 'MESH_UNINITIALIZED' }), 'utf8'),
        errorMessage: 'Mesh auth is not initialized',
      }
    }
    const urls = selectOrderedEndpointUrls(input.peer.endpoints)
    if (urls.length === 0) {
      return {
        ok: false,
        status: 503,
        contentType: 'application/json; charset=utf-8',
        headers: {},
        body: Buffer.from(JSON.stringify({ ok: false, error: 'NO_HTTP_ENDPOINT' }), 'utf8'),
        errorMessage: `Peer ${input.peer.nodeId} has no HTTP/HTTPS endpoints`,
      }
    }
    const bodyBytes = input.rawBody ?? new Uint8Array(0)
    const timeoutMs = input.timeoutMs ?? 60_000
    let lastError = 'Peer unreachable'

    for (const baseUrl of urls) {
      const signedHeaders = auth.signHttpRequest({
        method: input.method,
        pathAndQuery: input.pathAndQuery,
        ...(bodyBytes.byteLength > 0 ? { body: bodyBytes } : {}),
        ...(input.principalAssertion ? { principalAssertion: input.principalAssertion } : {}),
      })
      const controller = new AbortController()
      const untrack = this.trackController(input.peer.nodeId, controller)
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      timer.unref?.()
      try {
        const res = await this.fetchImpl(`${baseUrl}${input.pathAndQuery}`, {
          method: input.method,
          headers: {
            ...(input.contentType ? { 'content-type': input.contentType } : {}),
            ...(input.customHeaders ?? {}),
            ...signedHeaders,
          },
          ...(bodyBytes.byteLength > 0 && input.method !== 'GET' && input.method !== 'HEAD'
            ? { body: Buffer.from(bodyBytes) }
            : {}),
          signal: controller.signal,
        })
        const outHeaders: Record<string, string> = {}
        res.headers.forEach((v, k) => {
          outHeaders[k.toLowerCase()] = v
        })
        const respBody = new Uint8Array(await res.arrayBuffer())
        return {
          ok: res.ok,
          status: res.status,
          contentType: outHeaders['content-type'] ?? 'application/octet-stream',
          headers: outHeaders,
          body: respBody,
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
      } finally {
        clearTimeout(timer)
        untrack()
      }
    }

    return {
      ok: false,
      status: 503,
      contentType: 'application/json; charset=utf-8',
      headers: {},
      body: Buffer.from(JSON.stringify({ ok: false, error: 'PEER_UNREACHABLE', message: lastError }), 'utf8'),
      errorMessage: lastError,
    }
  }

  async openPeerSseStream(input: {
    readonly peer: Pick<MeshNodeDescriptor, 'nodeId' | 'endpoints'>
    readonly pathAndQuery: string
    readonly principalAssertion: MeshPrincipalAssertion
    readonly authOverride?: MeshAuth
    readonly connectTimeoutMs?: number
    readonly onFrame: (frame: MeshSseFrame) => void
    readonly onError?: (error: Error) => void
  }): Promise<
    | { readonly ok: true; readonly subscription: MeshSseSubscription }
    | { readonly ok: false; readonly status: number; readonly errorCode: string; readonly errorMessage: string }
  > {
    if (this.closed) {
      return { ok: false, status: 503, errorCode: 'CLIENT_CLOSED', errorMessage: 'Mesh HTTP client is closed' }
    }
    const auth = input.authOverride ?? this.getAuth()
    if (!auth) {
      return { ok: false, status: 503, errorCode: 'MESH_UNINITIALIZED', errorMessage: 'Mesh auth is not initialized' }
    }
    const urls = selectOrderedEndpointUrls(input.peer.endpoints)
    if (urls.length === 0) {
      return {
        ok: false,
        status: 503,
        errorCode: 'NO_HTTP_ENDPOINT',
        errorMessage: `Peer ${input.peer.nodeId} has no HTTP/HTTPS endpoints`,
      }
    }

    const connectTimeoutMs = input.connectTimeoutMs ?? 5_000
    let lastError = 'SSE stream unreachable'

    for (const baseUrl of urls) {
      const signedHeaders = auth.signHttpRequest({
        method: 'GET',
        pathAndQuery: input.pathAndQuery,
        principalAssertion: input.principalAssertion,
      })
      const controller = new AbortController()
      const untrack = this.trackController(input.peer.nodeId, controller)
      const connectTimer = setTimeout(() => controller.abort(), connectTimeoutMs)
      connectTimer.unref?.()
      try {
        const res = await this.fetchImpl(`${baseUrl}${input.pathAndQuery}`, {
          method: 'GET',
          headers: {
            accept: 'text/event-stream',
            'cache-control': 'no-cache',
            ...signedHeaders,
          },
          signal: controller.signal,
        })
        clearTimeout(connectTimer)

        if (!res.ok || !res.body) {
          const text = await res.text().catch(() => '')
          untrack()
          let parsed: Record<string, unknown> | undefined
          try {
            parsed = text ? (JSON.parse(text) as Record<string, unknown>) : undefined
          } catch {
            parsed = undefined
          }
          return {
            ok: false,
            status: res.status || 503,
            errorCode: typeof parsed?.error === 'string' ? parsed.error : 'SSE_REJECTED',
            errorMessage: typeof parsed?.message === 'string'
              ? parsed.message
              : typeof parsed?.reason === 'string'
              ? parsed.reason
              : `HTTP ${res.status}`,
          }
        }

        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let closedFlag = false
        const closed = (async () => {
          let buffer = ''
          let currentEvent = 'message'
          let currentId: string | undefined
          let dataLines: string[] = []
          const flushEvent = () => {
            if (dataLines.length > 0) {
              input.onFrame({
                event: currentEvent,
                ...(currentId !== undefined ? { id: currentId } : {}),
                data: dataLines.join('\n'),
              })
            }
            currentEvent = 'message'
            currentId = undefined
            dataLines = []
          }
          try {
            while (!closedFlag) {
              const chunk = await reader.read()
              if (chunk.done) break
              buffer += decoder.decode(chunk.value, { stream: true })
              let nl = buffer.indexOf('\n')
              while (nl !== -1) {
                const rawLine = buffer.slice(0, nl).replace(/\r$/u, '')
                buffer = buffer.slice(nl + 1)
                if (rawLine === '') {
                  flushEvent()
                } else if (!rawLine.startsWith(':')) {
                  const colon = rawLine.indexOf(':')
                  const field = colon === -1 ? rawLine : rawLine.slice(0, colon)
                  const value = colon === -1
                    ? ''
                    : rawLine.slice(colon + 1).replace(/^ /u, '')
                  if (field === 'event') currentEvent = value || 'message'
                  else if (field === 'id') currentId = value
                  else if (field === 'data') dataLines.push(value)
                }
                nl = buffer.indexOf('\n')
              }
            }
            flushEvent()
          } catch (error) {
            if (!closedFlag && !controller.signal.aborted) {
              input.onError?.(error instanceof Error ? error : new Error(String(error)))
            }
          } finally {
            untrack()
            await reader.cancel().catch(() => undefined)
          }
        })()

        return {
          ok: true,
          subscription: {
            close() {
              if (closedFlag) return
              closedFlag = true
              controller.abort()
            },
            closed,
          },
        }
      } catch (error) {
        clearTimeout(connectTimer)
        untrack()
        lastError = error instanceof Error ? error.message : String(error)
      }
    }

    return { ok: false, status: 503, errorCode: 'PEER_UNREACHABLE', errorMessage: lastError }
  }
}
