import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { MCP_APP_MIME_TYPE } from '../platform-mcp-apps.js'
import type { DiscoveredMcpServerConfig } from './mcp-apps-discovery.js'

const MCP_PROTOCOL_VERSION = '2025-03-26'
const MAX_JSON_RPC_MESSAGE_BYTES = 16 * 1024 * 1024
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000
const DEFAULT_IDLE_TIMEOUT_MS = 60_000
const DEFAULT_MAX_POOLED_CONNECTIONS = 16

interface JsonRpcError {
  readonly code: number
  readonly message: string
  readonly data?: unknown
}

interface JsonRpcResponse {
  readonly jsonrpc?: unknown
  readonly id?: string | number | null
  readonly result?: unknown
  readonly error?: JsonRpcError
}

export interface McpClientConnection {
  request(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<unknown>
  close(): Promise<void>
}

export interface McpAppsClientPoolOptions {
  readonly requestTimeoutMs?: number
  readonly idleTimeoutMs?: number
  readonly maxConnections?: number
  readonly env?: NodeJS.ProcessEnv
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function initializeParams(): Record<string, unknown> {
  return {
    protocolVersion: MCP_PROTOCOL_VERSION,
    clientInfo: { name: 'CordisX', version: '1.0.0' },
    capabilities: {
      extensions: {
        'io.modelcontextprotocol/ui': {
          mimeTypes: [MCP_APP_MIME_TYPE],
        },
      },
    },
  }
}

function serverFingerprint(server: DiscoveredMcpServerConfig): string {
  return createHash('sha256').update(JSON.stringify(server)).digest('hex')
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return await response.text()
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new Error('MCP HTTP response exceeds maximum byte limit')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks.map(chunk => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))).toString(
    'utf8',
  )
}

function parseSseJsonRpcResponse(body: string, expectedId: number): JsonRpcResponse | undefined {
  const lines = body.split(/\r?\n/u)
  let dataLines: string[] = []
  let fallback: JsonRpcResponse | undefined
  const flush = (): JsonRpcResponse | undefined => {
    if (dataLines.length === 0) return undefined
    const payload = dataLines.join('\n').trim()
    dataLines = []
    if (!payload || payload === '[DONE]') return undefined
    try {
      const parsed = JSON.parse(payload) as unknown
      const items = Array.isArray(parsed) ? parsed : [parsed]
      for (const item of items) {
        const rec = asRecord(item) as JsonRpcResponse | undefined
        if (!rec) continue
        if (rec.id === expectedId || String(rec.id) === String(expectedId)) return rec
        if (rec.result !== undefined || rec.error !== undefined) fallback = rec
      }
    } catch {
      // Ignore malformed SSE event chunks.
    }
    return undefined
  }
  for (const line of lines) {
    if (line === '') {
      const matched = flush()
      if (matched) return matched
      continue
    }
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart())
    }
  }
  return flush() ?? fallback
}

class StdioMcpClient implements McpClientConnection {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly pending = new Map<
    number,
    { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }
  >()
  private nextId = 1
  private closed = false
  private stdoutBuffer = ''
  private stdoutBytes = 0

  constructor(
    server: Extract<DiscoveredMcpServerConfig, { readonly transport: 'stdio' }>,
    private readonly defaultTimeoutMs: number,
    baseEnv: NodeJS.ProcessEnv,
  ) {
    this.child = spawn(server.command, [...server.args], {
      cwd: server.cwd,
      env: { ...baseEnv, ...server.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk: string) => this.onData(chunk))
    // Drain stderr so the child never blocks on a full stderr pipe.
    this.child.stderr.resume()
    this.child.once('error', error => this.failAll(error))
    this.child.once('exit', (code, signal) => {
      this.failAll(new Error(`MCP stdio server exited (${signal ?? code ?? 'unknown'})`))
    })
  }

  private onData(chunk: string): void {
    this.stdoutBytes += Buffer.byteLength(chunk, 'utf8')
    if (this.stdoutBytes > MAX_JSON_RPC_MESSAGE_BYTES) {
      this.failAll(new Error('MCP stdio message exceeds maximum byte limit'))
      void this.close()
      return
    }
    this.stdoutBuffer += chunk
    let newlineIndex = this.stdoutBuffer.indexOf('\n')
    while (newlineIndex >= 0) {
      const line = this.stdoutBuffer.slice(0, newlineIndex).trim()
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1)
      this.stdoutBytes = Buffer.byteLength(this.stdoutBuffer, 'utf8')
      if (line.length > 0) this.handleLine(line)
      newlineIndex = this.stdoutBuffer.indexOf('\n')
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return
    }
    const message = asRecord(parsed) as JsonRpcResponse | undefined
    if (!message || message.id === undefined || message.id === null) return
    const id = typeof message.id === 'number' ? message.id : Number(message.id)
    const entry = this.pending.get(id)
    if (!entry) return
    this.pending.delete(id)
    clearTimeout(entry.timer)
    if (message.error) {
      entry.reject(new Error(message.error.message || `MCP RPC error ${message.error.code}`))
    } else {
      entry.resolve(message.result)
    }
  }

  private failAll(error: Error): void {
    this.closed = true
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
  }

  async initialize(): Promise<void> {
    await this.request('initialize', initializeParams())
    this.notify('notifications/initialized', {})
  }

  notify(method: string, params?: Record<string, unknown>): void {
    if (this.closed || !this.child.stdin.writable) return
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) })}\n`)
  }

  async request(method: string, params?: Record<string, unknown>, timeoutMs = this.defaultTimeoutMs): Promise<unknown> {
    if (this.closed || !this.child.stdin.writable) {
      throw new Error('MCP stdio connection is closed')
    }
    const id = this.nextId++
    return await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`MCP stdio request timed out: ${method}`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer })
      const line = `${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`
      this.child.stdin.write(line, error => {
        if (error) {
          const entry = this.pending.get(id)
          if (entry) {
            this.pending.delete(id)
            clearTimeout(entry.timer)
            entry.reject(error)
          }
        }
      })
    })
  }

  async close(): Promise<void> {
    if (this.closed && this.child.exitCode !== null) return
    this.failAll(new Error('MCP stdio connection closed'))
    try {
      this.child.stdin.end()
    } catch { /* ignore */ }
    if (this.child.exitCode === null && !this.child.killed) {
      this.child.kill('SIGTERM')
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          if (this.child.exitCode === null) this.child.kill('SIGKILL')
          resolve()
        }, 500)
        timer.unref?.()
        this.child.once('exit', () => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
  }
}

class StreamableHttpMcpClient implements McpClientConnection {
  private nextId = 1
  private sessionId: string | undefined
  private closed = false

  constructor(
    private readonly server: Extract<DiscoveredMcpServerConfig, { readonly transport: 'http' }>,
    private readonly defaultTimeoutMs: number,
  ) {}

  private buildHeaders(): Record<string, string> {
    return {
      ...this.server.headers,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
    }
  }

  async initialize(): Promise<void> {
    await this.request('initialize', initializeParams())
    await this.notify('notifications/initialized', {})
  }

  private async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    if (this.closed) return
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), Math.min(this.defaultTimeoutMs, 5_000))
    timer.unref?.()
    try {
      await fetch(this.server.url, {
        method: 'POST',
        headers: this.buildHeaders(),
        body: JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }),
        signal: controller.signal,
      })
    } catch {
      // Notifications are best-effort.
    } finally {
      clearTimeout(timer)
    }
  }

  async request(method: string, params?: Record<string, unknown>, timeoutMs = this.defaultTimeoutMs): Promise<unknown> {
    if (this.closed) throw new Error('MCP HTTP client is closed')
    const id = this.nextId++
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    timer.unref?.()
    try {
      const response = await fetch(this.server.url, {
        method: 'POST',
        headers: this.buildHeaders(),
        body: JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }),
        signal: controller.signal,
      })
      const sid = response.headers.get('mcp-session-id')
      if (sid && sid.length <= 256) this.sessionId = sid
      if (!response.ok) {
        throw new Error(`MCP HTTP server returned ${response.status}`)
      }
      const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
      const text = await readBoundedResponseText(response, MAX_JSON_RPC_MESSAGE_BYTES)
      let parsed: JsonRpcResponse | undefined
      if (contentType.includes('text/event-stream')) {
        parsed = parseSseJsonRpcResponse(text, id)
      } else {
        const raw = JSON.parse(text) as unknown
        if (Array.isArray(raw)) {
          parsed = raw.find(item => asRecord(item)?.id === id) as JsonRpcResponse | undefined
        } else {
          parsed = asRecord(raw) as JsonRpcResponse | undefined
        }
      }
      if (!parsed) throw new Error(`Invalid MCP HTTP JSON-RPC response for ${method}`)
      if (parsed.error) {
        throw new Error(parsed.error.message || `MCP RPC error ${parsed.error.code}`)
      }
      return parsed.result
    } finally {
      clearTimeout(timer)
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    if (!this.sessionId) return
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 1_000)
    timer.unref?.()
    try {
      await fetch(this.server.url, {
        method: 'DELETE',
        headers: this.buildHeaders(),
        signal: controller.signal,
      })
    } catch {
      // Best-effort session teardown.
    } finally {
      clearTimeout(timer)
    }
  }
}

interface PooledEntry {
  readonly key: string
  readonly connection: Promise<McpClientConnection>
  lastUsedAt: number
  timer: ReturnType<typeof setTimeout>
}

/** Bounded, idle-timeout connection pool for stdio and Streamable HTTP MCP servers. */
export class McpAppsClientPool {
  private readonly entries = new Map<string, PooledEntry>()
  private readonly requestTimeoutMs: number
  private readonly idleTimeoutMs: number
  private readonly maxConnections: number
  private readonly env: NodeJS.ProcessEnv
  private disposed = false

  constructor(options: McpAppsClientPoolOptions = {}) {
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
    this.maxConnections = Math.max(1, options.maxConnections ?? DEFAULT_MAX_POOLED_CONNECTIONS)
    this.env = options.env ?? process.env
  }

  private scheduleEviction(key: string): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      void this.evict(key)
    }, this.idleTimeoutMs)
    timer.unref?.()
    return timer
  }

  private async evict(key: string): Promise<void> {
    const entry = this.entries.get(key)
    if (!entry) return
    this.entries.delete(key)
    clearTimeout(entry.timer)
    try {
      const conn = await entry.connection
      await conn.close()
    } catch { /* ignore */ }
  }

  private async evictOldestIfNeeded(): Promise<void> {
    while (this.entries.size >= this.maxConnections) {
      let oldestKey: string | undefined
      let oldestAt = Infinity
      for (const [key, entry] of this.entries) {
        if (entry.lastUsedAt < oldestAt) {
          oldestAt = entry.lastUsedAt
          oldestKey = key
        }
      }
      if (!oldestKey) break
      await this.evict(oldestKey)
    }
  }

  async getConnection(server: DiscoveredMcpServerConfig): Promise<McpClientConnection> {
    if (this.disposed) throw new Error('MCP client pool has been disposed')
    const key = serverFingerprint(server)
    const existing = this.entries.get(key)
    if (existing) {
      existing.lastUsedAt = Date.now()
      clearTimeout(existing.timer)
      existing.timer = this.scheduleEviction(key)
      return await existing.connection
    }
    await this.evictOldestIfNeeded()
    const connecting = (async (): Promise<McpClientConnection> => {
      const client = server.transport === 'stdio'
        ? new StdioMcpClient(server, this.requestTimeoutMs, this.env)
        : new StreamableHttpMcpClient(server, this.requestTimeoutMs)
      try {
        await client.initialize()
        return client
      } catch (error) {
        await client.close().catch(() => undefined)
        throw error
      }
    })()
    const entry: PooledEntry = {
      key,
      connection: connecting,
      lastUsedAt: Date.now(),
      timer: this.scheduleEviction(key),
    }
    this.entries.set(key, entry)
    try {
      return await connecting
    } catch (error) {
      if (this.entries.get(key) === entry) {
        this.entries.delete(key)
        clearTimeout(entry.timer)
      }
      throw error
    }
  }

  async request(
    server: DiscoveredMcpServerConfig,
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown> {
    const key = serverFingerprint(server)
    try {
      const conn = await this.getConnection(server)
      return await conn.request(method, params, timeoutMs)
    } catch (error) {
      if (server.transport === 'stdio') {
        // Evict broken stdio connections so subsequent requests can reconnect cleanly.
        await this.evict(key).catch(() => undefined)
      }
      throw error
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const keys = [...this.entries.keys()]
    await Promise.allSettled(keys.map(key => this.evict(key)))
  }
}
