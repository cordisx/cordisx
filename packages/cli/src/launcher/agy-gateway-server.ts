import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import path from 'node:path'
import { agyGatewayRoot } from '../cli/terminal-shared-service.js'
import { allowedLoopbackEmbedOrigin, startAgyWebManagerEmbedProxy } from './agy-embed-proxy.js'
import {
  anthropicResponseToChatCompletion,
  chatCompletionsToAnthropicRequest,
  chatCompletionsToGeminiRequest,
  chatCompletionsToResponsesRequest,
  chatCompletionToGeminiResponse,
  createAnthropicToChatSseTranslator,
  createGeminiToChatSseTranslator,
  createResponsesToChatSseTranslator,
  geminiRequestToChatCompletions,
  geminiResponseToChatCompletion,
  type OpenAiChatCompletionRequest,
  responsesObjectToChatCompletion,
} from './agy-protocol-translator.js'
import {
  type AgyActiveSelection,
  type AgyCatalogServiceEntry,
  buildAdvertisedAgyGatewayModels,
  CORDISX_ACTIVE_GATEWAY_MODEL,
  formatFriendlyAgyModelLabel,
  loadAggregatedAgyCatalog,
  resolveAgyGatewayRoute,
  selectInitialAgyActiveProvider,
} from './agy-provider-catalog.js'
import { type AgyLoopbackTlsBundle, ensureAgyLoopbackTlsBundle } from './agy-tls-ca.js'
import { safeDiagnosticMessage } from './diagnostic-redaction.js'

export interface AgyPublicServiceProjection {
  readonly id: string
  readonly displayName: string
  readonly brand: string
  readonly iconDataUrl: string
  readonly darkIconDataUrl: string
  readonly source: AgyCatalogServiceEntry['source']
  readonly defaultModelId: string
  readonly models: readonly { readonly id: string; readonly label: string }[]
}

export interface AgyGatewayPublicState {
  readonly profileId: string
  readonly gatewayUrl: string
  readonly webOrigin: string | null
  readonly embedHttpOrigin: string
  /** Per-launch embed capability; only delivered to the owned CDP Hub and the MCP App resource. */
  readonly embedToken: string
  readonly active: {
    readonly serviceId: string
    readonly modelId: string
    readonly serviceLabel: string
    readonly modelLabel: string
    readonly brand: string
    readonly iconDataUrl: string
    readonly darkIconDataUrl: string
    readonly updatedAt: string
  } | null
  readonly advertisedModels: readonly string[]
  readonly services: readonly AgyPublicServiceProjection[]
}

export interface AgyGatewayBindingRecord {
  readonly schemaVersion: 1
  readonly pid: number
  readonly profileId: string
  readonly gatewayUrl: string
  readonly gatewayPort: number
  readonly embedHttpOrigin: string
  readonly gatewayTokenFile: string
  readonly controlTokenFile: string
  readonly caCertPath: string
  readonly combinedCaBundlePath: string
}

export interface StartAgyGatewayServerOptions {
  readonly profileRoot: string
  readonly profileId: string
  readonly configPath: string
  readonly environment: NodeJS.ProcessEnv
  readonly port?: number
  readonly initialServiceId?: string
  readonly initialModelId?: string
  readonly getWebOrigin?: () => string | undefined
  readonly loadCatalog?: (gatewayPort: number | undefined) => Promise<readonly AgyCatalogServiceEntry[]>
  readonly onActiveChanged?: (state: AgyGatewayPublicState) => void
}

export interface RunningAgyGatewayServer {
  readonly binding: AgyGatewayBindingRecord
  readonly tls: AgyLoopbackTlsBundle
  readonly gatewayToken: string
  readonly controlToken: string
  getState(forceRefresh?: boolean): Promise<AgyGatewayPublicState>
  setActiveProvider(input: { readonly serviceId: string; readonly modelId?: string }): Promise<AgyGatewayPublicState>
  setMcpHttpHandler(handler: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | undefined): void
  /** Allow an owned Antigravity Hub origin to frame the proxied Web Manager. */
  allowEmbedFrameAncestor(origin: string): void
  subscribe(listener: (state: AgyGatewayPublicState) => void): () => void
  close(): Promise<void>
}

function sendJson(res: ServerResponse, status: number, payload: unknown, extraHeaders?: Record<string, string>): void {
  if (res.headersSent) {
    res.destroy()
    return
  }
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  res.end(JSON.stringify(payload))
}

async function readJsonBody(req: IncomingMessage, maxBytes = 32 * 1024 * 1024): Promise<Record<string, unknown>> {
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

function verifyToken(req: IncomingMessage, url: URL, expectedToken: string): boolean {
  const auth = String(req.headers.authorization ?? '')
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
  const apiKey = String(req.headers['x-api-key'] ?? req.headers['x-goog-api-key'] ?? url.searchParams.get('key') ?? '')
  const supplied = bearer || apiKey
  const expectedBuf = Buffer.from(expectedToken, 'utf8')
  const actualBuf = Buffer.from(supplied, 'utf8')
  return expectedBuf.length === actualBuf.length && timingSafeEqual(expectedBuf, actualBuf)
}

async function ensureSecretTokenFile(filePath: string, prefix: string): Promise<string> {
  try {
    const existing = (await readFile(filePath, 'utf8')).trim()
    if (existing.startsWith(prefix) && existing.length >= prefix.length + 48) return existing
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const token = `${prefix}${randomBytes(32).toString('hex')}`
  await writeFile(filePath, `${token}\n`, { mode: 0o600 })
  if (process.platform !== 'win32') await chmod(filePath, 0o600)
  return token
}

function resolveOpenAiEndpoint(baseUrl: string, suffix: '/chat/completions' | '/responses'): string {
  const clean = baseUrl.replace(/\/+$/u, '')
  if (/\/v\d+(?:beta\d*)?$/iu.test(clean)) return `${clean}${suffix}`
  return `${clean}/v1${suffix}`
}

function resolveAnthropicMessagesEndpoint(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/u, '')
  if (clean.endsWith('/v1/messages') || clean.endsWith('/messages')) return clean
  if (clean.endsWith('/v1')) return `${clean}/messages`
  return `${clean}/v1/messages`
}

async function fetchUpstreamResponse(
  targetUrl: string,
  headers: Readonly<Record<string, string>>,
  body: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Response> {
  return await fetch(targetUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
    signal,
  })
}

async function pipeTranslatedSse(
  upstream: Response,
  res: ServerResponse,
  translator: { pushChunk(chunk: string): readonly string[]; flush(): readonly string[] },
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

async function pipeRawSseOrBody(upstream: Response, res: ServerResponse): Promise<void> {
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

export function agyGatewayBindingPath(profileRoot: string): string {
  return path.join(profileRoot, 'gateway.json')
}

export function agyActiveProviderPath(profileRoot: string): string {
  return path.join(profileRoot, 'active-provider.json')
}

export async function readPersistedAgyActiveSelection(profileRoot: string): Promise<AgyActiveSelection | undefined> {
  try {
    const raw = JSON.parse(await readFile(agyActiveProviderPath(profileRoot), 'utf8')) as {
      readonly serviceId?: unknown
      readonly modelId?: unknown
      readonly updatedAt?: unknown
    }
    if (typeof raw.serviceId === 'string' && raw.serviceId && typeof raw.modelId === 'string' && raw.modelId) {
      return {
        serviceId: raw.serviceId,
        modelId: raw.modelId,
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
      }
    }
  } catch { /* Missing or unreadable persisted selection falls back cleanly. */ }
  return undefined
}

async function persistAgyActiveSelection(profileRoot: string, selection: AgyActiveSelection): Promise<void> {
  const filePath = agyActiveProviderPath(profileRoot)
  await writeFile(filePath, `${JSON.stringify(selection, null, 2)}\n`, { mode: 0o600 })
  if (process.platform !== 'win32') await chmod(filePath, 0o600)
}

export async function startAgyGatewayServer(options: StartAgyGatewayServerOptions): Promise<RunningAgyGatewayServer> {
  await mkdir(options.profileRoot, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') await chmod(options.profileRoot, 0o700)

  const tls = await ensureAgyLoopbackTlsBundle(options.profileRoot, options.profileId, options.environment)
  const gatewayTokenFile = path.join(options.profileRoot, 'gateway-token')
  const controlTokenFile = path.join(options.profileRoot, 'control-token')
  const gatewayToken = await ensureSecretTokenFile(gatewayTokenFile, 'cx_agy_gw_')
  const controlToken = await ensureSecretTokenFile(controlTokenFile, 'cx_agy_ctl_')

  let gatewayPort: number | undefined
  let mcpHttpHandler: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | undefined
  let cachedCatalog: { readonly at: number; readonly services: readonly AgyCatalogServiceEntry[] } | undefined
  let activeSelection = await readPersistedAgyActiveSelection(options.profileRoot)
  const listeners = new Set<(state: AgyGatewayPublicState) => void>()
  const sseClients = new Set<ServerResponse>()
  const inflight = new Set<AbortController>()

  const embedProxy = await startAgyWebManagerEmbedProxy({
    getWebOrigin: () => options.getWebOrigin?.(),
  })

  const loadServices = async (force = false): Promise<readonly AgyCatalogServiceEntry[]> => {
    if (!force && cachedCatalog && Date.now() - cachedCatalog.at < 2_000) {
      return cachedCatalog.services
    }
    const loader = options.loadCatalog
      ?? ((port: number | undefined) =>
        loadAggregatedAgyCatalog({
          configPath: options.configPath,
          profileId: options.profileId,
          environment: options.environment,
          ...(port === undefined ? {} : { gatewayPort: port }),
        }))
    const services = await loader(gatewayPort)
    cachedCatalog = { at: Date.now(), services }
    if (
      !activeSelection
      || !services.some(service => service.id === activeSelection!.serviceId)
    ) {
      const initial = selectInitialAgyActiveProvider(services, {
        ...(options.initialServiceId === undefined ? {} : { serviceId: options.initialServiceId }),
        ...(options.initialModelId === undefined ? {} : { modelId: options.initialModelId }),
      })
      if (initial) {
        activeSelection = initial
        await persistAgyActiveSelection(options.profileRoot, initial).catch(() => undefined)
      }
    }
    return services
  }

  if (options.initialServiceId) {
    const services = await loadServices(true)
    const selected = selectInitialAgyActiveProvider(services, {
      serviceId: options.initialServiceId,
      ...(options.initialModelId === undefined ? {} : { modelId: options.initialModelId }),
    })
    if (!selected || selected.serviceId !== options.initialServiceId) {
      await embedProxy.close()
      throw new Error(`Model service "${options.initialServiceId}" is not available in profile "${options.profileId}"`)
    }
    if (
      options.initialModelId !== undefined
      && !services.find(s => s.id === selected.serviceId)?.models.some(m => m.id === options.initialModelId)
    ) {
      await embedProxy.close()
      throw new Error(
        `Model "${options.initialModelId}" is not in service "${options.initialServiceId}" catalog`,
      )
    }
    activeSelection = selected
    await persistAgyActiveSelection(options.profileRoot, selected)
  } else {
    await loadServices(true)
  }

  const buildPublicState = (services: readonly AgyCatalogServiceEntry[]): AgyGatewayPublicState => {
    const activeSvc = activeSelection
      ? services.find(service => service.id === activeSelection!.serviceId) ?? services[0]
      : services[0]
    const activeModelId = activeSvc
      ? (activeSelection && activeSvc.id === activeSelection.serviceId
        ? activeSelection.modelId
        : activeSvc.defaultModelId)
      : undefined
    const active = activeSvc && activeModelId
      ? {
        serviceId: activeSvc.id,
        modelId: activeModelId,
        serviceLabel: activeSvc.displayName,
        modelLabel: activeSvc.models.find(item => item.id === activeModelId)?.label
          ?? formatFriendlyAgyModelLabel(activeSvc.id, activeModelId),
        brand: activeSvc.brand,
        iconDataUrl: activeSvc.iconDataUrl,
        darkIconDataUrl: activeSvc.darkIconDataUrl,
        updatedAt: activeSelection?.updatedAt ?? new Date().toISOString(),
      }
      : null
    return {
      profileId: options.profileId,
      gatewayUrl: `https://127.0.0.1:${gatewayPort ?? 0}`,
      webOrigin: options.getWebOrigin?.() ?? null,
      embedHttpOrigin: embedProxy.embedHttpOrigin,
      embedToken: embedProxy.embedToken,
      active,
      advertisedModels: buildAdvertisedAgyGatewayModels(
        services,
        active ? { serviceId: active.serviceId, modelId: active.modelId } : undefined,
      ),
      services: services.map(service => ({
        id: service.id,
        displayName: service.displayName,
        brand: service.brand,
        iconDataUrl: service.iconDataUrl,
        darkIconDataUrl: service.darkIconDataUrl,
        source: service.source,
        defaultModelId: service.defaultModelId,
        models: service.models,
      })),
    }
  }

  const notifySubscribers = (state: AgyGatewayPublicState) => {
    const encoded = `event: state\ndata: ${JSON.stringify(state)}\n\n`
    for (const client of sseClients) {
      try {
        client.write(encoded)
      } catch {
        sseClients.delete(client)
      }
    }
    for (const listener of listeners) {
      try {
        listener(state)
      } catch { /* Listener isolation. */ }
    }
    options.onActiveChanged?.(state)
  }

  const executeChatCompletion = async (
    body: OpenAiChatCompletionRequest,
    signal: AbortSignal,
  ): Promise<
    | { readonly kind: 'json'; readonly status: number; readonly payload: Record<string, unknown> }
    | {
      readonly kind: 'stream'
      readonly upstream: Response
      readonly translator?: { pushChunk(chunk: string): readonly string[]; flush(): readonly string[] }
    }
  > => {
    const services = await loadServices()
    const route = resolveAgyGatewayRoute(
      typeof body.model === 'string' ? body.model : CORDISX_ACTIVE_GATEWAY_MODEL,
      services,
      activeSelection,
    )
    const { service, modelId } = route
    const responseModelName = route.requestedModel
    const stream = Boolean(body.stream)

    const authHeaders: Record<string, string> = {
      ...(service.apiKey ? { authorization: `Bearer ${service.apiKey}` } : {}),
      ...service.headers,
    }

    if (service.upstreamProtocol === 'openai-completions') {
      const targetUrl = resolveOpenAiEndpoint(service.baseUrl, '/chat/completions')
      const upstream = await fetchUpstreamResponse(targetUrl, authHeaders, { ...body, model: modelId }, signal)
      if (!upstream.ok) {
        const text = await upstream.text().catch(() => 'Upstream error')
        return { kind: 'json', status: upstream.status, payload: { error: { message: text } } }
      }
      if (stream) return { kind: 'stream', upstream }
      const json = await upstream.json() as Record<string, unknown>
      return { kind: 'json', status: 200, payload: { ...json, model: responseModelName } }
    }

    if (service.upstreamProtocol === 'openai-responses' || service.upstreamProtocol === 'cordisx-service-model-api') {
      const targetModel = service.upstreamProtocol === 'cordisx-service-model-api'
        ? `${service.id}::${modelId}`
        : modelId
      const targetUrl = service.upstreamProtocol === 'cordisx-service-model-api'
        ? `${service.baseUrl}/responses`
        : resolveOpenAiEndpoint(service.baseUrl, '/responses')
      const payload = chatCompletionsToResponsesRequest(body, targetModel)
      const upstream = await fetchUpstreamResponse(targetUrl, authHeaders, payload, signal)

      if (!upstream.ok && service.upstreamProtocol === 'cordisx-service-model-api' && upstream.status === 400) {
        const errText = await upstream.text().catch(() => '')
        if (errText.includes('Selected service does not support this protocol')) {
          const fallbackChat = await fetchUpstreamResponse(
            `${service.baseUrl}/chat/completions`,
            authHeaders,
            { ...body, model: targetModel },
            signal,
          )
          if (fallbackChat.ok) {
            if (stream) return { kind: 'stream', upstream: fallbackChat }
            const json = await fallbackChat.json() as Record<string, unknown>
            return { kind: 'json', status: 200, payload: { ...json, model: responseModelName } }
          }
        } else {
          return { kind: 'json', status: upstream.status, payload: { error: { message: errText } } }
        }
      }

      if (!upstream.ok) {
        const text = await upstream.text().catch(() => 'Upstream Responses error')
        return { kind: 'json', status: upstream.status, payload: { error: { message: text } } }
      }
      if (stream) {
        return {
          kind: 'stream',
          upstream,
          translator: createResponsesToChatSseTranslator(responseModelName),
        }
      }
      const json = await upstream.json() as Record<string, unknown>
      return {
        kind: 'json',
        status: 200,
        payload: responsesObjectToChatCompletion(json, responseModelName),
      }
    }

    if (service.upstreamProtocol === 'google-generative-ai') {
      const root = agyGatewayRoot(service.baseUrl, 'google-generative-ai')
      const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent'
      const targetUrl = `${root}/v1beta/models/${encodeURIComponent(modelId)}:${action}`
      const geminiHeaders: Record<string, string> = {
        ...service.headers,
        ...(service.apiKey ? { 'x-goog-api-key': service.apiKey } : {}),
      }
      const payload = chatCompletionsToGeminiRequest(body)
      const upstream = await fetchUpstreamResponse(targetUrl, geminiHeaders, payload, signal)
      if (!upstream.ok) {
        const text = await upstream.text().catch(() => 'Upstream Gemini error')
        return { kind: 'json', status: upstream.status, payload: { error: { message: text } } }
      }
      if (stream) {
        return {
          kind: 'stream',
          upstream,
          translator: createGeminiToChatSseTranslator(responseModelName),
        }
      }
      const json = await upstream.json() as Record<string, unknown>
      return {
        kind: 'json',
        status: 200,
        payload: geminiResponseToChatCompletion(json, responseModelName),
      }
    }

    const anthropicUrl = resolveAnthropicMessagesEndpoint(service.baseUrl)
    const anthropicHeaders: Record<string, string> = {
      'anthropic-version': '2023-06-01',
      ...(service.apiKey ? { 'x-api-key': service.apiKey, authorization: `Bearer ${service.apiKey}` } : {}),
      ...service.headers,
    }
    const payload = chatCompletionsToAnthropicRequest(body, modelId)
    const upstream = await fetchUpstreamResponse(anthropicUrl, anthropicHeaders, payload, signal)
    if (!upstream.ok) {
      const text = await upstream.text().catch(() => 'Upstream Anthropic error')
      return { kind: 'json', status: upstream.status, payload: { error: { message: text } } }
    }
    if (stream) {
      return {
        kind: 'stream',
        upstream,
        translator: createAnthropicToChatSseTranslator(responseModelName),
      }
    }
    const json = await upstream.json() as Record<string, unknown>
    return {
      kind: 'json',
      status: 200,
      payload: anthropicResponseToChatCompletion(json, responseModelName),
    }
  }

  const handleGatewayRequest = async (req: IncomingMessage, res: ServerResponse, signal: AbortSignal) => {
    const url = new URL(req.url ?? '/', `https://127.0.0.1:${gatewayPort ?? 443}`)

    const origin = req.headers.origin
    const corsHeaders: Record<string, string> = origin && allowedLoopbackEmbedOrigin(origin)
      ? {
        'access-control-allow-origin': origin,
        'access-control-allow-headers': 'authorization, content-type, x-api-key',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
      }
      : {}
    if (req.method === 'OPTIONS' && url.pathname.startsWith('/cordisx/agy/')) {
      res.writeHead(204, corsHeaders)
      res.end()
      return
    }

    if (url.pathname === '/healthz' && req.method === 'GET') {
      const services = await loadServices()
      const state = buildPublicState(services)
      sendJson(res, 200, {
        status: 'ok',
        profileId: options.profileId,
        active: state.active,
        webOrigin: state.webOrigin,
      })
      return
    }

    if (url.pathname === '/mcp') {
      // Streamable HTTP MCP can switch every Antigravity prompt to another upstream: require the control token.
      if (!verifyToken(req, url, controlToken)) {
        sendJson(res, 401, { error: { message: 'CordisX AGY control token required' } })
        return
      }
      if (!mcpHttpHandler) {
        sendJson(res, 404, { error: { message: 'CordisX AGY MCP endpoint is not enabled' } })
        return
      }
      await mcpHttpHandler(req, res)
      return
    }

    if (url.pathname.startsWith('/cordisx/agy/v1/')) {
      if (!verifyToken(req, url, controlToken)) {
        sendJson(res, 401, { error: { message: 'CordisX AGY control token required' } }, corsHeaders)
        return
      }
      if (url.pathname === '/cordisx/agy/v1/state' && req.method === 'GET') {
        const services = await loadServices(url.searchParams.get('refresh') === '1')
        sendJson(res, 200, buildPublicState(services), corsHeaders)
        return
      }
      if (url.pathname === '/cordisx/agy/v1/provider' && req.method === 'POST') {
        const body = await readJsonBody(req, 64 * 1024)
        if (typeof body.serviceId !== 'string' || !body.serviceId.trim()) {
          sendJson(res, 400, { error: { message: 'serviceId is required' } }, corsHeaders)
          return
        }
        const nextState = await api.setActiveProvider({
          serviceId: body.serviceId.trim(),
          ...(typeof body.modelId === 'string' && body.modelId.trim() ? { modelId: body.modelId.trim() } : {}),
        })
        sendJson(res, 200, nextState, corsHeaders)
        return
      }
      if (url.pathname === '/cordisx/agy/v1/events' && req.method === 'GET') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-store',
          connection: 'keep-alive',
          ...corsHeaders,
        })
        const initial = buildPublicState(await loadServices())
        res.write(`event: state\ndata: ${JSON.stringify(initial)}\n\n`)
        sseClients.add(res)
        req.on('close', () => sseClients.delete(res))
        return
      }
      sendJson(res, 404, { error: { message: 'Unknown CordisX AGY control route' } }, corsHeaders)
      return
    }

    if (!verifyToken(req, url, gatewayToken)) {
      sendJson(res, 401, { error: { message: 'Invalid AGY local gateway credentials' } })
      return
    }

    if ((url.pathname === '/v1/models' || url.pathname === '/models') && req.method === 'GET') {
      const services = await loadServices()
      const data = [
        {
          id: CORDISX_ACTIVE_GATEWAY_MODEL,
          object: 'model',
          owned_by: 'cordisx',
          display_name: 'CordisX Active Route (Hot-Switch)',
        },
        ...services.flatMap(service =>
          service.models.map(model => ({
            id: `${service.id}/${model.id}`,
            object: 'model',
            owned_by: service.id,
            display_name: `${service.displayName} / ${model.label}`,
          }))
        ),
      ]
      sendJson(res, 200, { object: 'list', data })
      return
    }

    if ((url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions') && req.method === 'POST') {
      const body = await readJsonBody(req) as unknown as OpenAiChatCompletionRequest
      const outcome = await executeChatCompletion(body, signal)
      if (outcome.kind === 'json') {
        sendJson(res, outcome.status, outcome.payload)
        return
      }
      if (outcome.translator) await pipeTranslatedSse(outcome.upstream, res, outcome.translator)
      else await pipeRawSseOrBody(outcome.upstream, res)
      return
    }

    if ((url.pathname === '/v1/responses' || url.pathname === '/responses') && req.method === 'POST') {
      const body = await readJsonBody(req)
      const services = await loadServices()
      const route = resolveAgyGatewayRoute(
        typeof body.model === 'string' ? body.model : CORDISX_ACTIVE_GATEWAY_MODEL,
        services,
        activeSelection,
      )
      const { service, modelId } = route
      const targetModel = service.upstreamProtocol === 'cordisx-service-model-api'
        ? `${service.id}::${modelId}`
        : modelId
      const targetUrl = service.upstreamProtocol === 'cordisx-service-model-api'
        ? `${service.baseUrl}/responses`
        : resolveOpenAiEndpoint(service.baseUrl, '/responses')
      const authHeaders: Record<string, string> = {
        ...(service.apiKey ? { authorization: `Bearer ${service.apiKey}` } : {}),
        ...service.headers,
      }
      const upstream = await fetchUpstreamResponse(targetUrl, authHeaders, { ...body, model: targetModel }, signal)
      await pipeRawSseOrBody(upstream, res)
      return
    }

    const geminiMatch = /^\/v1beta\/models\/(.+):(generateContent|streamGenerateContent)$/u.exec(url.pathname)
    if (geminiMatch && req.method === 'POST') {
      const rawModel = decodeURIComponent(geminiMatch[1]!)
      const isStream = geminiMatch[2] === 'streamGenerateContent'
      const geminiBody = await readJsonBody(req)
      const chatReq = geminiRequestToChatCompletions(geminiBody, rawModel, false)
      const outcome = await executeChatCompletion(chatReq, signal)
      if (outcome.kind !== 'json' || outcome.status !== 200) {
        sendJson(
          res,
          outcome.kind === 'json' ? outcome.status : 502,
          outcome.kind === 'json' ? outcome.payload : {
            error: { message: 'Unexpected stream outcome' },
          },
        )
        return
      }
      const geminiResp = chatCompletionToGeminiResponse(outcome.payload)
      if (isStream) {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-store',
        })
        res.end(`data: ${JSON.stringify(geminiResp)}\r\n\r\n`)
      } else {
        sendJson(res, 200, geminiResp)
      }
      return
    }

    sendJson(res, 404, { error: { message: `Unsupported AGY gateway endpoint: ${url.pathname}` } })
  }

  const httpsGateway = createHttpsServer(
    { key: tls.serverKeyPem, cert: tls.serverCertPem },
    (req, res) => {
      const controller = new AbortController()
      inflight.add(controller)
      res.on('close', () => {
        controller.abort()
        inflight.delete(controller)
      })
      void handleGatewayRequest(req, res, controller.signal).catch(error => {
        sendJson(res, 400, { error: { type: 'cordisx_agy_gateway_error', message: safeDiagnosticMessage(error) } })
      })
    },
  )

  await new Promise<void>((resolve, reject) => {
    httpsGateway.once('error', reject)
    httpsGateway.listen(options.port ?? 0, '127.0.0.1', resolve)
  })
  gatewayPort = (httpsGateway.address() as { port: number }).port

  const binding: AgyGatewayBindingRecord = {
    schemaVersion: 1,
    pid: process.pid,
    profileId: options.profileId,
    gatewayUrl: `https://127.0.0.1:${gatewayPort}`,
    gatewayPort,
    embedHttpOrigin: embedProxy.embedHttpOrigin,
    gatewayTokenFile,
    controlTokenFile,
    caCertPath: tls.caCertPath,
    combinedCaBundlePath: tls.combinedCaBundlePath,
  }
  const bindingFile = agyGatewayBindingPath(options.profileRoot)
  await writeFile(bindingFile, `${JSON.stringify(binding, null, 2)}\n`, { mode: 0o600 })
  if (process.platform !== 'win32') await chmod(bindingFile, 0o600)

  const api: RunningAgyGatewayServer = {
    binding,
    tls,
    gatewayToken,
    controlToken,
    async getState(forceRefresh = false) {
      const services = await loadServices(forceRefresh)
      return buildPublicState(services)
    },
    async setActiveProvider(input) {
      const services = await loadServices(true)
      const service = services.find(item => item.id === input.serviceId)
      if (!service) {
        throw new Error(
          `Unknown or disabled model service "${input.serviceId}"; available: ${
            services.map(item => item.id).join(', ') || 'none'
          }`,
        )
      }
      const modelId = input.modelId ?? service.defaultModelId
      if (!service.models.some(item => item.id === modelId)) {
        throw new Error(`Model "${modelId}" is not available in service "${service.id}"`)
      }
      activeSelection = {
        serviceId: service.id,
        modelId,
        updatedAt: new Date().toISOString(),
      }
      await persistAgyActiveSelection(options.profileRoot, activeSelection)
      const nextState = buildPublicState(services)
      notifySubscribers(nextState)
      return nextState
    },
    setMcpHttpHandler(handler) {
      mcpHttpHandler = handler
    },
    allowEmbedFrameAncestor(origin) {
      embedProxy.allowFrameAncestor(origin)
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async close() {
      for (const client of sseClients) client.end()
      sseClients.clear()
      for (const controller of inflight) controller.abort()
      inflight.clear()
      httpsGateway.closeAllConnections()
      await Promise.all([
        new Promise<void>(resolve => httpsGateway.close(() => resolve())),
        embedProxy.close(),
      ])
      await rm(bindingFile, { force: true }).catch(() => undefined)
    },
  }

  return api
}
