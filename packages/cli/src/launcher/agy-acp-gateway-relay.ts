import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse, validateHeaderValue } from 'node:http'
import { agyGatewayRoot, anthropicBaseUrlForService } from '../cli/terminal-shared-service.js'
import type { HomeConfigProviderProtocol } from '../config/home-config.js'
import {
  anthropicResponseToChatCompletion,
  chatCompletionsToAnthropicRequest,
  chatCompletionsToResponsesRequest,
  chatCompletionToGeminiResponse,
  createAnthropicToChatSseTranslator,
  createChatToGeminiSseTranslator,
  createResponsesToChatSseTranslator,
  geminiRequestToChatCompletions,
  responsesObjectToChatCompletion,
} from './agy-protocol-translator.js'
import { validateChannelServiceHeaders } from './channel-claude-route.js'
import { safeDiagnosticMessage } from './diagnostic-redaction.js'

const MAX_REQUEST_BYTES = 32 * 1024 * 1024

export interface AgyAcpGatewayRelayUpstream {
  readonly protocol: HomeConfigProviderProtocol
  readonly baseUrl: string
  readonly apiKey?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly allowedModels: readonly string[]
  readonly reasoningEffort?: string
}

export interface RunningAgyAcpGatewayRelay {
  readonly baseUrl: string
  readonly apiKey: string
  readonly wireProtocol: 'genai'
  close(): Promise<void>
}

interface SseTranslator {
  pushChunk(chunk: string): readonly string[]
  flush(): readonly string[]
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent || res.destroyed) {
    res.destroy()
    return
  }
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(payload))
}

function verifySessionToken(req: IncomingMessage, url: URL, expectedToken: string): boolean {
  const auth = String(req.headers.authorization ?? '')
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
  const apiKey = String(
    req.headers['x-goog-api-key'] ?? req.headers['x-api-key'] ?? url.searchParams.get('key') ?? '',
  )
  const supplied = bearer || apiKey
  const expectedBuf = Buffer.from(expectedToken, 'utf8')
  const actualBuf = Buffer.from(supplied, 'utf8')
  return expectedBuf.length === actualBuf.length && timingSafeEqual(expectedBuf, actualBuf)
}

async function readJsonBody(req: IncomingMessage, maxBytes = MAX_REQUEST_BYTES): Promise<Record<string, unknown>> {
  let total = 0
  const chunks: Buffer[] = []
  for await (const part of req) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part)
    total += chunk.length
    if (total > maxBytes) throw new Error('Request exceeds maximum size')
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  const parsed: unknown = text.trim() ? JSON.parse(text) : {}
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JSON object body is required')
  }
  return parsed as Record<string, unknown>
}

/** Extract Gemini model ID and action from `/v1beta/models/<model>:<action>`, supporting raw and `%2F` slashes. */
export function parseAgyGeminiModelPath(
  pathname: string,
): { readonly modelId: string; readonly action: 'generateContent' | 'streamGenerateContent' } | undefined {
  const match = /^\/v1(?:beta)?\/models\/(.+):(generateContent|streamGenerateContent)$/u.exec(pathname)
  if (!match) return undefined
  let modelId: string
  try {
    modelId = decodeURIComponent(match[1]!)
  } catch {
    return undefined
  }
  if (!modelId || /[\r\n\0]/u.test(modelId)) return undefined
  return {
    modelId,
    action: match[2] as 'generateContent' | 'streamGenerateContent',
  }
}

function resolveOpenAiEndpoint(baseUrl: string, suffix: '/chat/completions' | '/responses'): string {
  const clean = baseUrl.replace(/\/+$/u, '')
  if (/\/v\d+(?:beta\d*)?$/iu.test(clean)) return `${clean}${suffix}`
  return `${clean}/v1${suffix}`
}

function resolveAnthropicMessagesEndpoint(baseUrl: string): string {
  const clean = anthropicBaseUrlForService(baseUrl).replace(/\/+$/u, '')
  if (clean.endsWith('/v1/messages') || clean.endsWith('/messages')) return clean
  if (clean.endsWith('/v1')) return `${clean}/messages`
  return `${clean}/v1/messages`
}

function encodeGeminiModelPath(modelId: string): string {
  return modelId.split('/').map(encodeURIComponent).join('/')
}

function chainTranslators(first: SseTranslator, second: SseTranslator): SseTranslator {
  return {
    pushChunk(chunk: string) {
      const out: string[] = []
      for (const intermediate of first.pushChunk(chunk)) {
        out.push(...second.pushChunk(intermediate))
      }
      return out
    },
    flush() {
      const out: string[] = []
      for (const intermediate of first.flush()) {
        out.push(...second.pushChunk(intermediate))
      }
      out.push(...second.flush())
      return out
    },
  }
}

async function pipeTranslatedSse(
  upstream: Response,
  res: ServerResponse,
  translator: SseTranslator,
): Promise<void> {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-store',
    connection: 'keep-alive',
  })
  const reader = upstream.body?.getReader()
  if (!reader) {
    for (const frame of translator.flush()) res.write(frame)
    res.end()
    return
  }
  const decoder = new TextDecoder()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const text = decoder.decode(value, { stream: true })
      for (const frame of translator.pushChunk(text)) res.write(frame)
    }
    const tail = decoder.decode()
    if (tail) {
      for (const frame of translator.pushChunk(tail)) res.write(frame)
    }
    for (const frame of translator.flush()) res.write(frame)
    res.end()
  } finally {
    reader.releaseLock()
  }
}

async function pipeRawResponse(upstream: Response, res: ServerResponse): Promise<void> {
  const contentType = upstream.headers.get('content-type') ?? 'application/json; charset=utf-8'
  res.writeHead(upstream.status, {
    'content-type': contentType,
    'cache-control': 'no-store',
  })
  const reader = upstream.body?.getReader()
  if (!reader) {
    res.end()
    return
  }
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      res.write(Buffer.from(value))
    }
    res.end()
  } finally {
    reader.releaseLock()
  }
}

function sendGeminiPayload(res: ServerResponse, payload: Record<string, unknown>, isStream: boolean): void {
  if (isStream) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-store',
    })
    res.end(`data: ${JSON.stringify(payload)}\r\n\r\n`)
    return
  }
  sendJson(res, 200, payload)
}

function buildUpstreamRequest(
  upstream: AgyAcpGatewayRelayUpstream,
  modelId: string,
  geminiBody: Record<string, unknown>,
  isStream: boolean,
): {
  readonly url: string
  readonly headers: Record<string, string>
  readonly body: Record<string, unknown>
} {
  const extraHeaders = upstream.headers ?? {}
  if (upstream.protocol === 'google-generative-ai') {
    const root = agyGatewayRoot(upstream.baseUrl, 'google-generative-ai')
    const suffix = isStream ? 'streamGenerateContent?alt=sse' : 'generateContent'
    let outboundGeminiBody = geminiBody
    if (upstream.reasoningEffort) {
      const existingGenConfig = geminiBody.generationConfig
          && typeof geminiBody.generationConfig === 'object'
          && !Array.isArray(geminiBody.generationConfig)
        ? geminiBody.generationConfig as Record<string, unknown>
        : {}
      const existingThinking = existingGenConfig.thinkingConfig
          && typeof existingGenConfig.thinkingConfig === 'object'
          && !Array.isArray(existingGenConfig.thinkingConfig)
        ? existingGenConfig.thinkingConfig as Record<string, unknown>
        : {}
      let nextThinking: Record<string, unknown> | undefined
      if (upstream.reasoningEffort === 'none') {
        nextThinking = { ...existingThinking, thinkingBudget: 0 }
      } else {
        const level = ({
          minimal: 'MINIMAL',
          low: 'LOW',
          medium: 'MEDIUM',
          high: 'HIGH',
          xhigh: 'HIGH',
          max: 'HIGH',
        } as const)[upstream.reasoningEffort as 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max']
        if (level) {
          nextThinking = { ...existingThinking, thinkingLevel: level }
        }
      }
      if (nextThinking) {
        outboundGeminiBody = {
          ...geminiBody,
          generationConfig: {
            ...existingGenConfig,
            thinkingConfig: nextThinking,
          },
        }
      }
    }
    return {
      url: `${root}/v1beta/models/${encodeGeminiModelPath(modelId)}:${suffix}`,
      headers: {
        'content-type': 'application/json',
        ...extraHeaders,
        ...(upstream.apiKey ? { 'x-goog-api-key': upstream.apiKey } : {}),
      },
      body: outboundGeminiBody,
    }
  }

  const baseChatRequest = geminiRequestToChatCompletions(geminiBody, modelId, isStream)
  const chatRequest = upstream.reasoningEffort
    ? { ...baseChatRequest, reasoning_effort: upstream.reasoningEffort }
    : baseChatRequest
  if (upstream.protocol === 'openai-completions') {
    return {
      url: resolveOpenAiEndpoint(upstream.baseUrl, '/chat/completions'),
      headers: {
        'content-type': 'application/json',
        ...extraHeaders,
        ...(upstream.apiKey ? { authorization: `Bearer ${upstream.apiKey}` } : {}),
      },
      body: chatRequest,
    }
  }
  if (upstream.protocol === 'openai-responses') {
    return {
      url: resolveOpenAiEndpoint(upstream.baseUrl, '/responses'),
      headers: {
        'content-type': 'application/json',
        ...extraHeaders,
        ...(upstream.apiKey ? { authorization: `Bearer ${upstream.apiKey}` } : {}),
      },
      body: chatCompletionsToResponsesRequest(chatRequest, modelId),
    }
  }
  return {
    url: resolveAnthropicMessagesEndpoint(upstream.baseUrl),
    headers: {
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
      ...extraHeaders,
      ...(upstream.apiKey ? { 'x-api-key': upstream.apiKey, authorization: `Bearer ${upstream.apiKey}` } : {}),
    },
    body: chatCompletionsToAnthropicRequest(chatRequest, modelId),
  }
}

function isSseContentType(contentType: string | null): boolean {
  return typeof contentType === 'string' && contentType.toLowerCase().includes('text/event-stream')
}

function streamTranslatorFor(protocol: HomeConfigProviderProtocol, modelId: string): SseTranslator {
  const toGemini = createChatToGeminiSseTranslator()
  if (protocol === 'openai-completions') return toGemini
  if (protocol === 'openai-responses') {
    return chainTranslators(createResponsesToChatSseTranslator(modelId), toGemini)
  }
  return chainTranslators(createAnthropicToChatSseTranslator(modelId), toGemini)
}

function jsonToGeminiResponse(
  protocol: HomeConfigProviderProtocol,
  upstreamJson: Record<string, unknown>,
  modelId: string,
): Record<string, unknown> {
  if (protocol === 'google-generative-ai') return upstreamJson
  if (protocol === 'openai-responses') {
    return chatCompletionToGeminiResponse(responsesObjectToChatCompletion(upstreamJson, modelId))
  }
  if (protocol === 'anthropic-messages') {
    return chatCompletionToGeminiResponse(anthropicResponseToChatCompletion(upstreamJson, modelId))
  }
  return chatCompletionToGeminiResponse(upstreamJson)
}

/**
 * Starts a session-scoped loopback Gemini (`genai`) gateway relay for `agy acp --stdio`.
 * Translates Gemini `generateContent` / `streamGenerateContent` requests into the selected
 * CordisX service's upstream protocol while keeping real upstream credentials out of `agy`.
 */
export async function startAgyAcpGatewayRelay(
  upstream: AgyAcpGatewayRelayUpstream,
): Promise<RunningAgyAcpGatewayRelay> {
  const base = new URL(upstream.baseUrl)
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.hash) {
    throw new Error('AGY_ACP_RELAY_URL_INVALID')
  }
  if (upstream.apiKey !== undefined) {
    try {
      validateHeaderValue('authorization', `Bearer ${upstream.apiKey}`)
    } catch {
      throw new Error('AGY_ACP_RELAY_CREDENTIAL_INVALID')
    }
  }
  if (upstream.headers) {
    try {
      validateChannelServiceHeaders(upstream.headers)
    } catch {
      throw new Error('AGY_ACP_RELAY_HEADERS_INVALID')
    }
  }
  if (upstream.allowedModels.some(model => !model || /[\r\n\0,]/u.test(model))) {
    throw new Error('AGY_ACP_RELAY_MODELS_INVALID')
  }
  const allowedModels = new Set(upstream.allowedModels)
  if (allowedModels.size === 0) {
    throw new Error('AGY_ACP_RELAY_MODELS_INVALID')
  }

  const sessionApiKey = `cx_agy_acp_${randomBytes(32).toString('hex')}`
  const inflight = new Set<AbortController>()
  let closed = false

  const handleRequest = async (req: IncomingMessage, res: ServerResponse, signal: AbortSignal) => {
    if (closed) {
      sendJson(res, 503, { error: { message: 'AGY ACP gateway relay is closing' } })
      return
    }
    if (!req.url?.startsWith('/') || req.url.startsWith('//')) {
      sendJson(res, 400, { error: { message: 'Malformed request URL' } })
      return
    }
    let url: URL
    try {
      url = new URL(req.url, 'http://127.0.0.1')
    } catch {
      sendJson(res, 400, { error: { message: 'Malformed request URL' } })
      return
    }
    if (!verifySessionToken(req, url, sessionApiKey)) {
      sendJson(res, 401, { error: { message: 'Invalid AGY ACP gateway credentials' } })
      return
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: { message: 'Method not allowed' } })
      return
    }
    const parsed = parseAgyGeminiModelPath(url.pathname)
    if (!parsed) {
      sendJson(res, 404, { error: { message: `Unsupported AGY ACP relay endpoint: ${url.pathname}` } })
      return
    }
    if (!allowedModels.has(parsed.modelId)) {
      sendJson(res, 403, { error: { message: 'Requested model is not authorized for this AGY ACP session' } })
      return
    }

    const geminiBody = await readJsonBody(req)
    const isStream = parsed.action === 'streamGenerateContent'
    const outbound = buildUpstreamRequest(upstream, parsed.modelId, geminiBody, isStream)
    const response = await fetch(outbound.url, {
      method: 'POST',
      headers: outbound.headers,
      body: JSON.stringify(outbound.body),
      redirect: 'error',
      signal,
    })

    if (!response.ok) {
      await response.text().catch(() => '')
      sendJson(res, response.status, {
        error: { message: `Upstream model service returned HTTP ${response.status}` },
      })
      return
    }

    if (upstream.protocol === 'google-generative-ai') {
      await pipeRawResponse(response, res)
      return
    }

    if (isStream && isSseContentType(response.headers.get('content-type'))) {
      await pipeTranslatedSse(response, res, streamTranslatorFor(upstream.protocol, parsed.modelId))
      return
    }

    const upstreamJson = await response.json() as Record<string, unknown>
    const geminiResponse = jsonToGeminiResponse(upstream.protocol, upstreamJson, parsed.modelId)
    sendGeminiPayload(res, geminiResponse, isStream)
  }

  const server = createServer((req, res) => {
    const controller = new AbortController()
    inflight.add(controller)
    res.on('close', () => {
      controller.abort()
      inflight.delete(controller)
    })
    void handleRequest(req, res, controller.signal).catch(error => {
      if (controller.signal.aborted || res.destroyed) return
      sendJson(res, 502, {
        error: { type: 'cordisx_agy_acp_relay_error', message: safeDiagnosticMessage(error) },
      })
    })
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
    throw new Error('AGY_ACP_RELAY_UNAVAILABLE')
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    apiKey: sessionApiKey,
    wireProtocol: 'genai',
    async close() {
      if (closed) return
      closed = true
      for (const controller of inflight) controller.abort()
      inflight.clear()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}
