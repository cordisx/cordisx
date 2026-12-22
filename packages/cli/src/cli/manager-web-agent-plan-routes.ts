import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isGuestPrincipal, type ManagerPrincipal } from './manager-auth-principal.js'

const PUBLIC_PAY_RE = /^\/pay\/[A-Za-z0-9_-]{8,128}\/?$/u
const PUBLIC_PAY_CARD_RE = /^\/pay\/[A-Za-z0-9_-]{8,128}\/card\.(?:png|svg)$/u
const PUBLIC_ASSET_RE = /^\/pay-assets\/[A-Za-z0-9._-]+$/u
const PUBLIC_SHARE_JSON_RE = /^\/v1\/booster\/shares\/[A-Za-z0-9_-]{8,128}$/u
const PUBLIC_SHARE_CARD_RE = /^\/v1\/booster\/shares\/[A-Za-z0-9_-]{8,128}\/card\.(?:png|svg)$/u
const ALLOWED_AUTH_PATH_RE = /^\/v1\/(?:quota|models|plans|rules|usage(?:\/history|\/summary)?|booster(?:\/.+)?)$/u
const LOOPBACK_ORIGIN_RE = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/u
const MAX_PROXY_BODY_BYTES = 256 * 1024
const PROXY_TIMEOUT_MS = 30_000

interface AgentPlanRuntimeDescriptor {
  readonly origin: string
  readonly relayToken: string
  readonly pid?: number
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  })
  response.end(body)
}

function runtimeCandidates(homeDir?: string): string[] {
  const dirs: string[] = []
  if (homeDir) dirs.push(homeDir)
  const fallback = homedir()
  if (fallback && fallback !== homeDir) dirs.push(fallback)
  return dirs.map(dir =>
    join(dir, '.cordisx', 'managed-services', 'agent-plan', 'agent-plan-gateway', 'state', 'runtime.json')
  )
}

async function resolveAgentPlanRuntime(homeDir?: string): Promise<AgentPlanRuntimeDescriptor | null> {
  for (const filePath of runtimeCandidates(homeDir)) {
    try {
      const raw = JSON.parse(await readFile(filePath, 'utf8')) as Partial<AgentPlanRuntimeDescriptor>
      if (typeof raw?.origin !== 'string' || !LOOPBACK_ORIGIN_RE.test(raw.origin)) continue
      const relayToken = typeof raw.relayToken === 'string' ? raw.relayToken : ''
      return {
        origin: raw.origin,
        relayToken,
        ...(typeof raw.pid === 'number' ? { pid: raw.pid } : {}),
      }
    } catch {
      // Try next candidate path.
    }
  }
  return null
}

async function readRequestBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > MAX_PROXY_BODY_BYTES) {
      throw new Error('Request body too large')
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

async function forwardProxyResponse(
  response: ServerResponse,
  upstream: Response,
  isHead: boolean,
): Promise<void> {
  const outHeaders: Record<string, string> = {
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  }
  for (const name of ['content-type', 'content-disposition', 'cache-control', 'x-frame-options']) {
    const value = upstream.headers.get(name)
    if (value) outHeaders[name] = value
  }
  upstream.headers.forEach((value, name) => {
    const lower = name.toLowerCase()
    if (lower.startsWith('x-agent-plan-') && value) outHeaders[lower] = value
  })
  if (!outHeaders['cache-control']) outHeaders['cache-control'] = 'no-store'
  const body = isHead ? Buffer.alloc(0) : Buffer.from(await upstream.arrayBuffer())
  if (!isHead) outHeaders['content-length'] = String(body.length)
  response.writeHead(upstream.status, outHeaders)
  response.end(body)
}

function isPublicAgentPlanPath(pathname: string): boolean {
  return PUBLIC_PAY_RE.test(pathname)
    || PUBLIC_PAY_CARD_RE.test(pathname)
    || PUBLIC_ASSET_RE.test(pathname)
    || PUBLIC_SHARE_JSON_RE.test(pathname)
    || PUBLIC_SHARE_CARD_RE.test(pathname)
}

export async function handlePublicAgentPlanRoutes({
  request,
  response,
  url,
  homeDir,
}: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly homeDir?: string
}): Promise<boolean> {
  const method = (request.method ?? 'GET').toUpperCase()
  if ((method !== 'GET' && method !== 'HEAD') || !isPublicAgentPlanPath(url.pathname)) {
    return false
  }
  const runtime = await resolveAgentPlanRuntime(homeDir)
  if (!runtime) {
    sendJson(response, 503, {
      error: { code: 'AGENT_PLAN_UNAVAILABLE', message: 'Agent Plan backend is not running.' },
    })
    return true
  }
  try {
    const upstream = await fetch(`${runtime.origin}${url.pathname}${url.search}`, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
    })
    await forwardProxyResponse(response, upstream, method === 'HEAD')
  } catch {
    sendJson(response, 502, {
      error: { code: 'AGENT_PLAN_PROXY_FAILED', message: 'Failed to reach Agent Plan backend.' },
    })
  }
  return true
}

export async function handleAuthenticatedAgentPlanRoutes({
  request,
  response,
  url,
  homeDir,
  principal,
}: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly homeDir?: string
  readonly principal: ManagerPrincipal
}): Promise<boolean> {
  if (!url.pathname.startsWith('/api/agent-plan/')) return false
  if (isGuestPrincipal(principal)) {
    sendJson(response, 403, { error: { code: 'FORBIDDEN', message: 'Guest sessions cannot access Agent Plan APIs.' } })
    return true
  }
  const strippedPath = url.pathname.slice('/api/agent-plan'.length)
  if (strippedPath.includes('..') || !ALLOWED_AUTH_PATH_RE.test(strippedPath)) {
    sendJson(response, 404, { error: { code: 'NOT_FOUND', message: 'Unsupported Agent Plan API path.' } })
    return true
  }
  const method = (request.method ?? 'GET').toUpperCase()
  if (method !== 'GET' && method !== 'POST' && method !== 'PUT') {
    sendJson(response, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Only GET, POST, and PUT are allowed.' } })
    return true
  }
  const runtime = await resolveAgentPlanRuntime(homeDir)
  if (!runtime) {
    sendJson(response, 503, {
      error: { code: 'AGENT_PLAN_UNAVAILABLE', message: 'Agent Plan backend is not running.' },
    })
    return true
  }
  let body: Buffer | undefined
  if (method === 'POST' || method === 'PUT') {
    try {
      body = await readRequestBody(request)
    } catch {
      sendJson(response, 413, { error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body exceeds limit.' } })
      return true
    }
  }
  const acceptHeader = request.headers.accept
  const headers: Record<string, string> = {
    accept: typeof acceptHeader === 'string' && acceptHeader.trim().length > 0
      ? acceptHeader
      : 'application/json',
  }
  if (runtime.relayToken) headers.authorization = `Bearer ${runtime.relayToken}`
  const contentType = request.headers['content-type']
  if (typeof contentType === 'string' && contentType) headers['content-type'] = contentType
  try {
    const upstream = await fetch(`${runtime.origin}${strippedPath}${url.search}`, {
      method,
      headers,
      ...(body && body.length > 0 ? { body: new Uint8Array(body) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
    })
    await forwardProxyResponse(response, upstream, false)
  } catch {
    sendJson(response, 502, {
      error: { code: 'AGENT_PLAN_PROXY_FAILED', message: 'Failed to reach Agent Plan backend.' },
    })
  }
  return true
}
