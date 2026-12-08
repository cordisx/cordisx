import {
  createServer as createHttpServer,
  type IncomingMessage,
  request as httpRequest,
  type ServerResponse,
} from 'node:http'
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https'
import type { AgyLoopbackTlsBundle } from './agy-tls-ca.js'

export function allowedLoopbackEmbedOrigin(originHeader: string | undefined): boolean {
  if (!originHeader) return true
  if (originHeader === 'null' || originHeader.startsWith('agy-mcp-app://')) return true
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

export interface RunningAgyEmbedProxy {
  readonly embedHttpOrigin: string
  readonly embedHttpsOrigin: string
  close(): Promise<void>
}

/**
 * Loopback-only HTTP + HTTPS embed proxy for CordisX Web Manager (`webOrigin`),
 * rewriting `Host`/`Origin` and relaxing `X-Frame-Options` / `frame-ancestors`
 * strictly for loopback CDP modals and `agy-mcp-app:` panels.
 */
export async function startAgyWebManagerEmbedProxy(options: {
  readonly tls: AgyLoopbackTlsBundle
  readonly getWebOrigin: () => string | undefined
}): Promise<RunningAgyEmbedProxy> {
  const proxyToWebManager = (req: IncomingMessage, res: ServerResponse) => {
    if (!allowedLoopbackEmbedOrigin(req.headers.origin)) {
      sendEmbedErrorJson(res, 403, 'EMBED_ORIGIN_DENIED')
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
    const targetUrl = new URL(req.url ?? '/', upstreamBase)
    const forwardHeaders: Record<string, string | string[] | undefined> = { ...req.headers }
    forwardHeaders.host = upstreamBase.host
    if (forwardHeaders.origin !== undefined) forwardHeaders.origin = upstreamBase.origin
    if (typeof forwardHeaders.referer === 'string') {
      try {
        const ref = new URL(forwardHeaders.referer)
        forwardHeaders.referer = `${upstreamBase.origin}${ref.pathname}${ref.search}`
      } catch {
        delete forwardHeaders.referer
      }
    }

    const clientRequest = (upstreamBase.protocol === 'https:' ? httpsRequest : httpRequest)(
      targetUrl,
      {
        method: req.method,
        headers: forwardHeaders,
      },
      upstreamRes => {
        const outHeaders: Record<string, string | string[] | undefined> = { ...upstreamRes.headers }
        delete outHeaders['x-frame-options']
        const csp = outHeaders['content-security-policy']
        if (typeof csp === 'string') {
          outHeaders['content-security-policy'] = csp.replace(
            /frame-ancestors\s+[^;]+/iu,
            "frame-ancestors 'self' https://127.0.0.1:* http://127.0.0.1:* https://localhost:* http://localhost:* agy-mcp-app:",
          )
        }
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
  const embedHttpsServer = createHttpsServer(
    { key: options.tls.serverKeyPem, cert: options.tls.serverCertPem },
    proxyToWebManager,
  )

  await new Promise<void>((resolve, reject) => {
    embedHttpServer.once('error', reject)
    embedHttpServer.listen(0, '127.0.0.1', resolve)
  })
  const embedHttpPort = (embedHttpServer.address() as { port: number }).port

  await new Promise<void>((resolve, reject) => {
    embedHttpsServer.once('error', reject)
    embedHttpsServer.listen(0, '127.0.0.1', resolve)
  })
  const embedHttpsPort = (embedHttpsServer.address() as { port: number }).port

  return {
    embedHttpOrigin: `http://127.0.0.1:${embedHttpPort}`,
    embedHttpsOrigin: `https://127.0.0.1:${embedHttpsPort}`,
    async close() {
      embedHttpServer.closeAllConnections()
      embedHttpsServer.closeAllConnections()
      await Promise.all([
        new Promise<void>(resolve => embedHttpServer.close(() => resolve())),
        new Promise<void>(resolve => embedHttpsServer.close(() => resolve())),
      ])
    },
  }
}
