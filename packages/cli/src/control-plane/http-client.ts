import { request as httpRequest } from 'node:http'
import { isLoopbackControlPlaneUrl } from './auth-discovery.js'
import {
  type ControlPlaneClientV1,
  controlPlaneError,
  type ControlPlaneResultV1,
  type ControlPlaneTaskEventEnvelopeV1,
} from './contracts.js'

export interface ControlPlaneHttpClientOptions {
  readonly baseUrl: string
  readonly token: string
  readonly timeoutMs?: number
}

export function createControlPlaneHttpClient(options: ControlPlaneHttpClientOptions): ControlPlaneClientV1 {
  if (!isLoopbackControlPlaneUrl(options.baseUrl)) {
    throw new Error(`Control Plane client refuses non-loopback endpoint: ${options.baseUrl}`)
  }
  const base = options.baseUrl.replace(/\/+$/u, '')
  const timeoutMs = options.timeoutMs ?? 60_000

  const callRpc = async <Value>(method: string, params: unknown = {}): Promise<ControlPlaneResultV1<Value>> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    timer.unref()
    try {
      const response = await fetch(`${base}/rpc`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${options.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ method, params }),
        signal: controller.signal,
      })
      const parsed = await response.json() as ControlPlaneResultV1<Value>
      return parsed
    } catch (error) {
      return controlPlaneError(
        'reconciliation-required',
        error instanceof Error
          ? `Control Plane RPC (${method}) transport failed: ${error.message}`
          : `Control Plane RPC (${method}) transport failed`,
      )
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    runtimes: {
      list: () => callRpc('runtimes.list'),
    },
    tasks: {
      list: input => callRpc('tasks.list', input ?? {}),
      get: input => callRpc('tasks.get', input),
      create: input => callRpc('tasks.create', input),
      send: input => callRpc('tasks.send', input),
      steer: input => callRpc('tasks.steer', input),
      interrupt: input => callRpc('tasks.interrupt', input),
      resume: input => callRpc('tasks.resume', input),
      events(input, onEvent) {
        const url = new URL(`${base}/tasks/events`)
        if (input.taskId) url.searchParams.set('taskId', input.taskId)
        if (input.sessionId) url.searchParams.set('sessionId', input.sessionId)
        if (input.providerId) url.searchParams.set('providerId', input.providerId)
        if (input.runtimeId) url.searchParams.set('runtimeId', input.runtimeId)
        if (input.afterSequence !== undefined) url.searchParams.set('afterSequence', String(input.afterSequence))

        let closed = false
        const req = httpRequest(
          url,
          {
            method: 'GET',
            headers: {
              authorization: `Bearer ${options.token}`,
              accept: 'text/event-stream',
            },
          },
          res => {
            if (res.statusCode !== 200) {
              res.resume()
              return
            }
            let buffer = ''
            res.setEncoding('utf8')
            res.on('data', (chunk: string) => {
              if (closed) return
              buffer += chunk
              let boundary = buffer.indexOf('\n\n')
              while (boundary !== -1) {
                const block = buffer.slice(0, boundary)
                buffer = buffer.slice(boundary + 2)
                boundary = buffer.indexOf('\n\n')
                const dataLines = block
                  .split('\n')
                  .filter(line => line.startsWith('data:'))
                  .map(line => line.slice(5).trim())
                if (dataLines.length > 0) {
                  try {
                    const event = JSON.parse(dataLines.join('\n')) as ControlPlaneTaskEventEnvelopeV1
                    if (!closed && event.contract === 'cordisx.control-plane.task-event/v1') {
                      onEvent(event)
                    }
                  } catch {
                    // Ignore malformed frame.
                  }
                }
              }
            })
          },
        )
        req.on('error', () => {
          // Stream closed or endpoint exited.
        })
        req.end()

        return {
          close() {
            if (closed) return
            closed = true
            req.destroy()
          },
        }
      },
    },
    providers: {
      list: () => callRpc('providers.list'),
      save: input => callRpc('providers.save', input),
      verify: input => callRpc('providers.verify', input ?? {}),
    },
    plugins: {
      list: () => callRpc('plugins.list'),
      enable: input => callRpc('plugins.enable', input),
      disable: input => callRpc('plugins.disable', input),
    },
  }
}
