import { randomBytes, timingSafeEqual } from 'node:crypto'
import {
  createServer as createHttpServer,
  type IncomingMessage,
  request as httpRequest,
  type ServerResponse,
} from 'node:http'
import { request as httpsRequest } from 'node:https'

/** Query parameter carrying the per-launch embed capability on the first framed navigation. */
export const AGY_EMBED_TOKEN_PARAM = '__cx_embed'

/** Loopback CORS policy for the authenticated gateway control API (never used to authorize the embed proxy). */
export function allowedLoopbackEmbedOrigin(originHeader: string | undefined): boolean {
  if (!originHeader) return false
  if (originHeader.startsWith('agy-mcp-app://')) return true
  try {
    const parsed = new URL(originHeader)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
  } catch {
    return false
  }
}

function sendEmbedErrorJson(res: ServerResponse, status: number, error: string): void {
  if (res.headersSent) {
    res.destroy()
    return
  }
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify({ error }))
}

function tokenMatches(expected: string, supplied: string | null): boolean {
  if (!supplied) return false
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(supplied, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value
}

/** Accepts only bare `http(s)://127.0.0.1|localhost[:port]` origins or the `agy-mcp-app:` scheme. */
function normalizeFrameAncestor(origin: string): string | undefined {
  if (origin === 'agy-mcp-app:' || origin.startsWith('agy-mcp-app://')) return 'agy-mcp-app:'
  try {
    const parsed = new URL(origin)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') return undefined
    return parsed.origin
  } catch {
    return undefined
  }
}

export interface RunningAgyEmbedProxy {
  readonly embedHttpOrigin: string
  /** Per-launch capability; deliver only through the owned CDP binding or the MCP App resource. */
  readonly embedToken: string
  /** Permit an owned Antigravity Hub origin to frame the proxied Web Manager. */
  allowFrameAncestor(origin: string): void
  close(): Promise<void>
}

/**
 * Loopback-only, capability-gated embed proxy for the CordisX Web Manager (`webOrigin`).
 *
 * A browser request is proxied only when:
 * - its `Host` is exactly this proxy's `127.0.0.1:<port>` authority (DNS-rebinding guard);
 * - it carries the per-launch `__cx_embed` token, or it is a `Sec-Fetch-Site: same-origin`
 *   follow-up from a document this proxy already served after token validation;
 * - any `Origin` equals this proxy's own origin, and state-changing methods always carry one.
 *
 * `frame-ancestors` is narrowed to `'self'`, `agy-mcp-app:` and explicitly registered Hub origins.
 * The listener stays plain HTTP because Antigravity's loopback certificate trust only covers its
 * default session, not the persistent MCP App webview partitions.
 */
export async function startAgyWebManagerEmbedProxy(options: {
  readonly getWebOrigin: () => string | undefined
  readonly embedToken?: string
}): Promise<RunningAgyEmbedProxy> {
  const embedToken = options.embedToken ?? randomBytes(24).toString('base64url')
  const frameAncestors = new Set<string>(['agy-mcp-app:'])
  let expectedHost = ''
  let selfOrigin = ''

  const authorize = (req: IncomingMessage): { readonly path: string } | { readonly error: string } => {
    if (firstHeader(req.headers.host) !== expectedHost) return { error: 'EMBED_HOST_DENIED' }
    const method = (req.method ?? 'GET').toUpperCase()
    const origin = firstHeader(req.headers.origin)
    const safeMethod = method === 'GET' || method === 'HEAD'
    if (!safeMethod && (!origin || origin === 'null')) return { error: 'EMBED_ORIGIN_REQUIRED' }
    if (origin !== undefined && origin !== selfOrigin) return { error: 'EMBED_ORIGIN_DENIED' }

    const url = new URL(req.url ?? '/', selfOrigin)
    const suppliedToken = url.searchParams.get(AGY_EMBED_TOKEN_PARAM)
    const sameOrigin = firstHeader(req.headers['sec-fetch-site']) === 'same-origin'
    if (suppliedToken !== null) {
      if (!tokenMatches(embedToken, suppliedToken)) return { error: 'EMBED_TOKEN_DENIED' }
      url.searchParams.delete(AGY_EMBED_TOKEN_PARAM)
    } else if (!sameOrigin) {
      return { error: 'EMBED_TOKEN_REQUIRED' }
    }
    return { path: `${url.pathname}${url.search}` }
  }

  const frameAncestorsDirective = () => `frame-ancestors 'self' ${[...frameAncestors].join(' ')}`

  const proxyToWebManager = (req: IncomingMessage, res: ServerResponse) => {
    const decision = authorize(req)
    if ('error' in decision) {
      sendEmbedErrorJson(res, 403, decision.error)
      req.resume()
      return
    }
    const targetWebOrigin = options.getWebOrigin()
    if (!targetWebOrigin) {
      res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(
        '<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;padding:24px;color:#64748b">'
          + 'CordisX Web Manager is starting or unavailable.</body>',
      )
      return
    }
    let upstreamBase: URL
    try {
      upstreamBase = new URL(targetWebOrigin)
    } catch {
      sendEmbedErrorJson(res, 503, 'INVALID_WEB_ORIGIN')
      return
    }
    if (upstreamBase.hostname !== '127.0.0.1' && upstreamBase.hostname !== 'localhost') {
      sendEmbedErrorJson(res, 503, 'NON_LOOPBACK_WEB_ORIGIN')
      return
    }
    const targetUrl = new URL(decision.path, upstreamBase)
    const forwardHeaders: Record<string, string | string[] | undefined> = { ...req.headers }
    forwardHeaders.host = upstreamBase.host
    if (forwardHeaders.origin !== undefined) forwardHeaders.origin = upstreamBase.origin
    if (typeof forwardHeaders.referer === 'string') {
      try {
        const ref = new URL(forwardHeaders.referer)
        ref.searchParams.delete(AGY_EMBED_TOKEN_PARAM)
        forwardHeaders.referer = ref.origin === selfOrigin
          ? `${upstreamBase.origin}${ref.pathname}${ref.search}`
          : undefined
      } catch {
        delete forwardHeaders.referer
      }
      if (forwardHeaders.referer === undefined) delete forwardHeaders.referer
    }

    const clientRequest = (upstreamBase.protocol === 'https:' ? httpsRequest : httpRequest)(
      targetUrl,
      { method: req.method, headers: forwardHeaders },
      upstreamRes => {
        const outHeaders: Record<string, string | string[] | undefined> = { ...upstreamRes.headers }
        delete outHeaders['x-frame-options']
        const csp = firstHeader(outHeaders['content-security-policy'])
        const directive = frameAncestorsDirective()
        outHeaders['content-security-policy'] = csp
          ? (/frame-ancestors\s+[^;]+/iu.test(csp)
            ? csp.replace(/frame-ancestors\s+[^;]+/iu, directive)
            : `${csp.replace(/;\s*$/u, '')}; ${directive}`)
          : directive
        res.writeHead(upstreamRes.statusCode ?? 502, outHeaders)
        upstreamRes.pipe(res)
      },
    )
    clientRequest.on('error', () => {
      if (!res.headersSent) sendEmbedErrorJson(res, 502, 'WEB_MANAGER_UNREACHABLE')
      else res.destroy()
    })
    req.pipe(clientRequest)
  }

  const embedHttpServer = createHttpServer(proxyToWebManager)
  await new Promise<void>((resolve, reject) => {
    embedHttpServer.once('error', reject)
    embedHttpServer.listen(0, '127.0.0.1', resolve)
  })
  const embedHttpPort = (embedHttpServer.address() as { port: number }).port
  expectedHost = `127.0.0.1:${embedHttpPort}`
  selfOrigin = `http://${expectedHost}`

  return {
    embedHttpOrigin: selfOrigin,
    embedToken,
    allowFrameAncestor(origin) {
      const normalized = normalizeFrameAncestor(origin)
      if (normalized && normalized !== selfOrigin) frameAncestors.add(normalized)
    },
    async close() {
      embedHttpServer.closeAllConnections()
      await new Promise<void>(resolve => embedHttpServer.close(() => resolve()))
    },
  }
}
