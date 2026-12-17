import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { safeDiagnosticMessage } from '../launcher/diagnostic-redaction.js'
import {
  type ControlPlaneServerRecord,
  ensureOwnerControlPlaneToken,
  publishControlPlaneServerRecord,
  removeControlPlaneServerRecord,
  verifyControlPlaneBearerToken,
} from './auth-discovery.js'
import {
  controlPlaneError,
  type ControlPlaneErrorEnvelopeV1,
  type ControlPlaneResultV1,
  httpStatusForControlPlaneError,
  isControlPlaneRuntimeId,
  parseTaskId,
} from './contracts.js'
import type { ControlPlaneService } from './service.js'

const MAX_BODY_BYTES = 4 * 1024 * 1024

export interface ControlPlaneHttpServerOptions {
  readonly homeDir: string
  readonly appId: string
  readonly profileId: string
  readonly configPath: string
  readonly generation: string
  readonly port?: number
  readonly service: ControlPlaneService
}

export interface RunningControlPlaneHttpServer {
  readonly baseUrl: string
  readonly port: number
  readonly tokenFile: string
  readonly record: ControlPlaneServerRecord
  close(): Promise<void>
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent) {
    res.destroy()
    return
  }
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(payload))
}

function sendResult(res: ServerResponse, result: ControlPlaneResultV1<unknown>): void {
  if (typeof result === 'object' && result !== null && 'ok' in result && (result as { ok?: unknown }).ok === false) {
    const err = result as ControlPlaneErrorEnvelopeV1
    sendJson(res, httpStatusForControlPlaneError(err.error.code), err)
    return
  }
  sendJson(res, 200, result)
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > MAX_BODY_BYTES) {
      throw new Error('Request body exceeds 4 MiB limit')
    }
    chunks.push(buf)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  const parsed: unknown = JSON.parse(text)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JSON object body is required')
  }
  return parsed as Record<string, unknown>
}

function taskTargetFromIdentifier(rawId: string): { taskId?: string; sessionId?: string } {
  return parseTaskId(rawId) ? { taskId: rawId } : { sessionId: rawId }
}

function lookupFromQuery(url: URL, pathTarget?: string) {
  const fromPath = pathTarget ? taskTargetFromIdentifier(pathTarget) : {}
  const taskId = url.searchParams.get('taskId') ?? fromPath.taskId
  const sessionId = url.searchParams.get('sessionId') ?? fromPath.sessionId
  const providerId = url.searchParams.get('providerId') ?? undefined
  const runtimeRaw = url.searchParams.get('runtimeId') ?? undefined
  return {
    ...(taskId ? { taskId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(providerId ? { providerId } : {}),
    ...(runtimeRaw ? { runtimeId: runtimeRaw as never } : {}),
  }
}

function rejectHostInternalTaskCreateFields(
  params: Record<string, unknown>,
): ControlPlaneErrorEnvelopeV1 | undefined {
  if ('executionPolicy' in params || 'developerInstructions' in params) {
    return controlPlaneError(
      'invalid-request',
      'executionPolicy and developerInstructions are host-internal and cannot be set via HTTP',
    )
  }
  return undefined
}

export async function startControlPlaneHttpServer(
  options: ControlPlaneHttpServerOptions,
): Promise<RunningControlPlaneHttpServer> {
  if (options.port !== undefined && (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535)) {
    throw new Error('Invalid control plane port')
  }
  const auth = await ensureOwnerControlPlaneToken(options.homeDir, options.appId, options.profileId)
  const activeStreams = new Set<() => void>()

  const dispatchRpc = async (
    method: string,
    params: Record<string, unknown>,
  ): Promise<ControlPlaneResultV1<unknown>> => {
    switch (method) {
      case 'runtimes.list':
        return await options.service.listRuntimes()
      case 'tasks.list':
        return await options.service.listTasks(params as never)
      case 'tasks.get':
        return await options.service.getTask(params as never)
      case 'tasks.create': {
        const rejected = rejectHostInternalTaskCreateFields(params)
        return rejected ?? await options.service.createTask(params as never)
      }
      case 'tasks.send':
        return await options.service.sendTask(params as never)
      case 'tasks.steer':
        return await options.service.steerTask(params as never)
      case 'tasks.interrupt':
        return await options.service.interruptTask(params as never)
      case 'tasks.resume':
        return await options.service.resumeTask(params as never)
      case 'providers.list':
        return await options.service.listProviders()
      case 'providers.save':
        return await options.service.saveProviders(params as never)
      case 'providers.verify':
        return await options.service.verifyProviders(params as never)
      case 'plugins.list':
        return await options.service.listPlugins()
      case 'plugins.enable':
        return await options.service.enablePlugin(params as never)
      case 'plugins.disable':
        return await options.service.disablePlugin(params as never)
      default:
        return controlPlaneError('unsupported-operation', `Unknown control plane RPC method: ${method}`)
    }
  }

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // Strictly reject browser cross-origin requests; control-plane is local owner-token only.
    const secFetchSite = req.headers['sec-fetch-site']
    if (req.headers.origin !== undefined || (secFetchSite !== undefined && secFetchSite !== 'none')) {
      sendResult(
        res,
        controlPlaneError('forbidden-origin', 'Browser cross-origin access to Control Plane is forbidden'),
      )
      return
    }
    if (!verifyControlPlaneBearerToken(req.headers.authorization, auth.token)) {
      sendResult(res, controlPlaneError('unauthorized', 'Valid owner Control Plane bearer token is required'))
      return
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = url.pathname
    const method = req.method ?? 'GET'

    // Symmetrical JSON-RPC endpoint
    if (pathname === '/control-plane/v1/rpc' && method === 'POST') {
      const body = await readJsonBody(req)
      if (typeof body.method !== 'string' || !body.method) {
        sendResult(res, controlPlaneError('invalid-request', 'RPC body requires string "method"'))
        return
      }
      const params = body.params !== undefined
        ? (body.params && typeof body.params === 'object' && !Array.isArray(body.params)
          ? body.params as Record<string, unknown>
          : null)
        : {}
      if (params === null) {
        sendResult(res, controlPlaneError('invalid-request', 'RPC "params" must be an object when provided'))
        return
      }
      sendResult(res, await dispatchRpc(body.method, params))
      return
    }

    // Runtimes
    if (pathname === '/control-plane/v1/runtimes' && method === 'GET') {
      sendResult(res, await options.service.listRuntimes())
      return
    }

    // Tasks collection & direct action routes
    if (pathname === '/control-plane/v1/tasks' && method === 'GET') {
      const runtimeRaw = url.searchParams.get('runtimeId') ?? undefined
      if (runtimeRaw !== undefined && !isControlPlaneRuntimeId(runtimeRaw)) {
        sendResult(res, controlPlaneError('invalid-request', `Unsupported runtimeId: ${runtimeRaw}`))
        return
      }
      const limitRaw = url.searchParams.get('limit')
      const limit = limitRaw !== null ? Number(limitRaw) : undefined
      const providerIds = url.searchParams.getAll('providerId').filter(Boolean)
      sendResult(
        res,
        await options.service.listTasks({
          ...(runtimeRaw ? { runtimeId: runtimeRaw } : {}),
          ...(providerIds.length ? { providerIds } : {}),
          ...(url.searchParams.get('cwd') ? { cwd: url.searchParams.get('cwd')! } : {}),
          ...(url.searchParams.get('search') ? { searchTerm: url.searchParams.get('search')! } : {}),
          ...(url.searchParams.get('cursor') ? { cursor: url.searchParams.get('cursor')! } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }),
      )
      return
    }

    if (pathname === '/control-plane/v1/tasks' && method === 'POST') {
      const body = await readJsonBody(req)
      const rejected = rejectHostInternalTaskCreateFields(body)
      sendResult(res, rejected ?? await options.service.createTask(body as never))
      return
    }

    if (pathname === '/control-plane/v1/tasks/list' && method === 'POST') {
      const body = await readJsonBody(req)
      sendResult(res, await options.service.listTasks(body as never))
      return
    }

    if (pathname === '/control-plane/v1/tasks/send' && method === 'POST') {
      const body = await readJsonBody(req)
      sendResult(res, await options.service.sendTask(body as never))
      return
    }

    if (pathname === '/control-plane/v1/tasks/steer' && method === 'POST') {
      const body = await readJsonBody(req)
      sendResult(res, await options.service.steerTask(body as never))
      return
    }

    if (pathname === '/control-plane/v1/tasks/interrupt' && method === 'POST') {
      const body = await readJsonBody(req)
      sendResult(res, await options.service.interruptTask(body as never))
      return
    }

    if (pathname === '/control-plane/v1/tasks/resume' && method === 'POST') {
      const body = await readJsonBody(req)
      sendResult(res, await options.service.resumeTask(body as never))
      return
    }

    // SSE events route (either `/control-plane/v1/tasks/events?...` or `/control-plane/v1/tasks/:id/events`)
    const taskRouteMatch = /^\/control-plane\/v1\/tasks\/([^/]+)(?:\/(send|steer|interrupt|resume|events))?$/u.exec(
      pathname,
    )
    if (
      pathname === '/control-plane/v1/tasks/events' && method === 'GET'
      || (taskRouteMatch?.[2] === 'events' && method === 'GET')
    ) {
      const pathTarget = taskRouteMatch?.[1] && taskRouteMatch[1] !== 'events'
        ? decodeURIComponent(taskRouteMatch[1])
        : undefined
      const afterRaw = url.searchParams.get('afterSequence') ?? req.headers['last-event-id']
      const afterSequence = typeof afterRaw === 'string' && /^\d+$/u.test(afterRaw) ? Number(afterRaw) : 0
      const pendingEvents: string[] = []
      let streamReady = false
      const writeFrame = (frame: string) => {
        if (!res.writableEnded && !res.destroyed) res.write(frame)
      }
      const subscribed = await options.service.subscribeTaskEvents(
        { ...lookupFromQuery(url, pathTarget), afterSequence },
        event => {
          const frame = `event: task-event\nid: ${event.sequence}\ndata: ${JSON.stringify(event)}\n\n`
          if (streamReady) writeFrame(frame)
          else pendingEvents.push(frame)
        },
      )
      if (!subscribed.ok) {
        sendResult(res, subscribed)
        return
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-content-type-options': 'nosniff',
      })
      streamReady = true
      for (const frame of pendingEvents.splice(0)) writeFrame(frame)
      const closeStream = () => {
        activeStreams.delete(closeStream)
        subscribed.close()
        if (!res.writableEnded) res.end()
      }
      activeStreams.add(closeStream)
      req.on('close', closeStream)
      res.on('close', closeStream)
      return
    }

    if (taskRouteMatch) {
      const targetId = decodeURIComponent(taskRouteMatch[1]!)
      const action = taskRouteMatch[2]
      if (!action && method === 'GET') {
        sendResult(res, await options.service.getTask(lookupFromQuery(url, targetId)))
        return
      }
      if (action && method === 'POST') {
        const body = await readJsonBody(req)
        const merged = { ...taskTargetFromIdentifier(targetId), ...body }
        if (action === 'send') sendResult(res, await options.service.sendTask(merged as never))
        else if (action === 'steer') sendResult(res, await options.service.steerTask(merged as never))
        else if (action === 'interrupt') sendResult(res, await options.service.interruptTask(merged as never))
        else if (action === 'resume') sendResult(res, await options.service.resumeTask(merged as never))
        return
      }
    }

    // Providers
    if (pathname === '/control-plane/v1/providers' && method === 'GET') {
      sendResult(res, await options.service.listProviders())
      return
    }
    if (pathname === '/control-plane/v1/providers' && method === 'POST') {
      const body = await readJsonBody(req)
      sendResult(res, await options.service.saveProviders(body as never))
      return
    }
    if (pathname === '/control-plane/v1/providers/verify' && method === 'POST') {
      const body = await readJsonBody(req)
      sendResult(res, await options.service.verifyProviders(body as never))
      return
    }

    // Plugins
    if (pathname === '/control-plane/v1/plugins' && method === 'GET') {
      sendResult(res, await options.service.listPlugins())
      return
    }
    if (pathname === '/control-plane/v1/plugins/enable' && method === 'POST') {
      const body = await readJsonBody(req)
      sendResult(res, await options.service.enablePlugin(body as never))
      return
    }
    if (pathname === '/control-plane/v1/plugins/disable' && method === 'POST') {
      const body = await readJsonBody(req)
      sendResult(res, await options.service.disablePlugin(body as never))
      return
    }
    const pluginMatch = /^\/control-plane\/v1\/plugins\/([^/]+)\/(enable|disable)$/u.exec(pathname)
    if (pluginMatch && method === 'POST') {
      const body = await readJsonBody(req)
      const payload = { ...body, pluginId: decodeURIComponent(pluginMatch[1]!) }
      sendResult(
        res,
        pluginMatch[2] === 'enable'
          ? await options.service.enablePlugin(payload as never)
          : await options.service.disablePlugin(payload as never),
      )
      return
    }

    sendResult(res, controlPlaneError('invalid-request', `Unsupported Control Plane route: ${method} ${pathname}`))
  }

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch(error => {
      const message = safeDiagnosticMessage(error)
      const isBadJson = error instanceof SyntaxError || message.includes('JSON') || message.includes('exceeds 4 MiB')
      sendResult(res, controlPlaneError(isBadJson ? 'invalid-request' : 'internal-error', message))
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })

  const port = (server.address() as AddressInfo).port
  const baseUrl = `http://127.0.0.1:${port}/control-plane/v1`
  const record = await publishControlPlaneServerRecord({
    homeDir: options.homeDir,
    appId: options.appId,
    profileId: options.profileId,
    configPath: options.configPath,
    generation: options.generation,
    baseUrl,
    tokenFile: auth.tokenFile,
  })

  return {
    baseUrl,
    port,
    tokenFile: auth.tokenFile,
    record,
    async close(): Promise<void> {
      for (const closeStream of [...activeStreams]) closeStream()
      activeStreams.clear()
      await removeControlPlaneServerRecord(
        options.homeDir,
        options.appId,
        options.profileId,
        options.generation,
      )
      server.closeAllConnections?.()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}
