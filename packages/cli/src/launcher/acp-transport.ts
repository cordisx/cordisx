import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { Readable, Transform, Writable } from 'node:stream'
import {
  client,
  type ClientConnection,
  type InitializeResponse,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from '@agentclientprotocol/sdk'

const MAX_FRAME_BYTES = 16 * 1024 * 1024

/** Bound an agent's newline-delimited output before the SDK buffers a complete frame. */
function frameLimit(): Transform {
  let pending = 0
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      for (const byte of chunk) {
        pending = byte === 10 ? 0 : pending + 1
        if (pending > MAX_FRAME_BYTES) return callback(new Error('ACP_FRAME_TOO_LARGE'))
      }
      callback(null, chunk)
    },
  })
}

export interface AcpTransportHandlers {
  readonly update: (notification: SessionNotification) => void
  readonly permission?: (
    request: RequestPermissionRequest,
    signal: AbortSignal,
  ) => Promise<RequestPermissionResponse>
}

/** One owned native process and one authenticated-by-stdio ACP connection. */
export class AcpTransport {
  private closing = false
  private constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly connection: ClientConnection,
  ) {
    child.once('error', () => connection.close(new Error('ACP_RUNTIME_FAILED')))
    child.once('exit', () => connection.close(new Error('ACP_RUNTIME_EXITED')))
    void connection.closed.then(() => {
      if (!this.closing && child.exitCode === null) child.kill('SIGTERM')
    })
  }

  static async start(options: {
    readonly executable: string
    readonly args: readonly string[]
    readonly cwd: string
    readonly env: NodeJS.ProcessEnv
    readonly handlers: AcpTransportHandlers
    readonly clientCapabilities?: Record<string, unknown>
    readonly initializationTimeoutMs?: number
  }) {
    const child = spawn(options.executable, [...options.args], {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    child.stderr.resume()
    // Register an error listener before awaiting spawn; the child may fail immediately.
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', () => reject(new Error('ACP_RUNTIME_START_FAILED')))
    })
    const incoming = child.stdout.pipe(frameLimit())
    const app = client({ name: 'cordisx' })
      .onNotification(methods.client.session.update, ({ params }) => options.handlers.update(params))
      .onRequest(methods.client.session.requestPermission, async ({ params, signal }) => {
        try {
          return await options.handlers.permission?.(params, signal) ?? { outcome: { outcome: 'cancelled' } }
        } catch {
          return { outcome: { outcome: 'cancelled' } }
        }
      })
    const stream = ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(incoming) as ReadableStream<Uint8Array>,
    )
    const transport = new AcpTransport(child, app.connect(stream))
    try {
      const initialization = await transport.request<InitializeResponse>('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: options.clientCapabilities ?? {},
        clientInfo: { name: 'cordisx', version: '1' },
      }, options.initializationTimeoutMs ?? 15_000)
      if (initialization.protocolVersion !== PROTOCOL_VERSION) throw new Error('ACP_VERSION_UNSUPPORTED')
      return { transport, initialization }
    } catch (error) {
      await transport.close()
      throw error
    }
  }

  get closed(): Promise<void> {
    return this.connection.closed
  }

  /** Timeouts close the connection: a late side effect must not be retried implicitly. */
  async request<Response = unknown>(
    method: string,
    params: unknown,
    timeoutMs?: number,
  ): Promise<Response> {
    const request = this.connection.agent.request<Response, unknown>(method, params)
    if (timeoutMs === undefined) return await request
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        request,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            this.connection.close(new Error('ACP_REQUEST_TIMEOUT'))
            reject(new Error('ACP_REQUEST_TIMEOUT'))
          }, timeoutMs)
          timer.unref()
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  async notify(method: string, params: unknown): Promise<void> {
    await this.connection.agent.notify(method, params)
  }

  async close(): Promise<void> {
    if (this.closing) return
    this.closing = true
    this.connection.close()
    this.child.stdin.end()
    if (this.child.exitCode !== null || this.child.signalCode !== null) return
    this.child.kill('SIGTERM')
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGKILL')
        resolve()
      }, 3_000)
      timer.unref()
      this.child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }
}
