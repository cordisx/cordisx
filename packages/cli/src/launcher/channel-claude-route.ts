import { randomBytes } from 'node:crypto'
import {
  createServer,
  type IncomingHttpHeaders,
  request as httpRequest,
  validateHeaderName,
  validateHeaderValue,
} from 'node:http'
import { request as httpsRequest } from 'node:https'
import { type ClaudeModelRecipient, reviewedClaudeModelRequest } from './reviewed-claude-model-request.js'

const hopHeaders = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]

function forwardedHeaders(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const output = { ...headers }
  const connection = headers.connection
  for (const name of [...hopHeaders, ...(typeof connection === 'string' ? connection.split(',') : [])]) {
    delete output[name.trim().toLowerCase()]
  }
  return output
}

export function validateChannelServiceHeaders(extraHeaders: Readonly<Record<string, string>>) {
  const names = new Set<string>()
  for (const [name, value] of Object.entries(extraHeaders)) {
    const normalized = name.toLowerCase()
    validateHeaderName(name)
    validateHeaderValue(name, value)
    if (
      names.has(normalized)
      || ['authorization', 'host', 'cookie', 'content-length', 'x-api-key', ...hopHeaders].includes(normalized)
    ) throw new Error('Invalid service headers')
    names.add(normalized)
  }
}

/**
 * The Claude ACP adapter uses a placeholder bearer token for gateways. Keep the
 * actual credential here, on a random loopback-only path, and set the same bearer
 * header used by CordisX's other Anthropic clients. Never follow redirects.
 */
export async function startChannelClaudeRoute(
  baseUrl: string,
  key: string,
  extraHeaders: Readonly<Record<string, string>> = {},
  recipient?: ClaudeModelRecipient,
) {
  const base = new URL(baseUrl)
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.hash) {
    throw new Error('CLAUDE_ROUTE_URL_INVALID')
  }
  try {
    validateHeaderValue('authorization', `Bearer ${key}`)
    validateChannelServiceHeaders(extraHeaders)
  } catch {
    throw new Error('CLAUDE_ROUTE_CREDENTIAL_INVALID')
  }
  const prefix = `/${randomBytes(32).toString('hex')}`
  const requests = new Set<ReturnType<typeof httpRequest>>()
  let closed = false
  const server = createServer(async (req, res) => {
    if (!req.url?.startsWith('/') || req.url.startsWith('//')) {
      res.writeHead(400).end()
      return
    }
    let incoming: URL
    try {
      incoming = new URL(req.url, 'http://127.0.0.1')
    } catch {
      res.writeHead(400).end()
      return
    }
    if (incoming.pathname !== prefix && !incoming.pathname.startsWith(`${prefix}/`)) {
      res.writeHead(404).end()
      return
    }
    const target = new URL(base.href)
    target.pathname = `${base.pathname.replace(/\/+$/u, '')}${incoming.pathname.slice(prefix.length)}`
    const query = new URLSearchParams(base.search)
    for (const [name, value] of incoming.searchParams) query.append(name, value)
    target.search = query.toString()
    const headers = forwardedHeaders(req.headers)
    delete headers.host
    delete headers.authorization
    delete headers['x-api-key']
    delete headers.cookie
    for (const [name, value] of Object.entries(extraHeaders)) headers[name.toLowerCase()] = value
    headers.authorization = `Bearer ${key}`
    let verifiedBody: Buffer | undefined
    if (recipient) {
      verifiedBody = await reviewedClaudeModelRequest(req, incoming.pathname.slice(prefix.length), recipient)
        .catch(() => undefined)
      if (!verifiedBody || res.destroyed || closed) {
        res.writeHead(403).end()
        return
      }
      headers['content-length'] = String(verifiedBody.length)
    }
    const upstream = (target.protocol === 'https:' ? httpsRequest : httpRequest)(target, {
      method: req.method,
      headers,
      agent: false,
    }, response => {
      if (response.statusCode && response.statusCode >= 300 && response.statusCode < 400) {
        response.resume()
        res.writeHead(502).end()
        return
      }
      res.writeHead(response.statusCode ?? 502, forwardedHeaders(response.headers))
      response.on('error', () => res.destroy())
      response.pipe(res)
    })
    requests.add(upstream)
    upstream.once('close', () => requests.delete(upstream))
    upstream.once('error', () => {
      if (!res.headersSent) res.writeHead(502).end()
      else res.destroy()
    })
    req.once('aborted', () => upstream.destroy())
    req.once('error', () => upstream.destroy())
    res.once('close', () => upstream.destroy())
    if (verifiedBody) upstream.end(verifiedBody)
    else req.pipe(upstream)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    server.close()
    throw new Error('CLAUDE_ROUTE_UNAVAILABLE')
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}${prefix}`,
    async close() {
      closed = true
      for (const request of requests) request.destroy()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}
