import { X509Certificate } from 'node:crypto'
import { access, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, request as httpRequest, type ServerResponse } from 'node:http'
import { request as httpsRequest } from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { type RunningAgyGatewayServer, startAgyGatewayServer } from '../packages/cli/src/launcher/agy-gateway-server.js'
import {
  buildAdvertisedAgyGatewayModels,
  CORDISX_ACTIVE_GATEWAY_MODEL,
  loadAggregatedAgyCatalog,
  MAX_ADVERTISED_GATEWAY_MODELS,
} from '../packages/cli/src/launcher/agy-provider-catalog.js'
import { applyAgyTlsTrustEnvironment } from '../packages/cli/src/launcher/agy-tls-ca.js'

const tempRoots: string[] = []
const closers: (() => Promise<void>)[] = []

afterEach(async () => {
  while (closers.length > 0) {
    const close = closers.pop()
    await close?.().catch(() => undefined)
  }
  for (const root of tempRoots.splice(0)) {
    await rm(root, { recursive: true, force: true })
  }
})

async function startMockHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse, bodyText: string) => void | Promise<void>,
): Promise<{ readonly origin: string }> {
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      void Promise.resolve(handler(req, res, Buffer.concat(chunks).toString('utf8'))).catch(err => {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: String(err) }))
      })
    })
  })
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', resolve)
  })
  closers.push(async () => {
    srv.closeAllConnections()
    await new Promise<void>(resolve => srv.close(() => resolve()))
  })
  const port = (srv.address() as { port: number }).port
  return { origin: `http://127.0.0.1:${port}` }
}

async function httpsJsonRequest(input: {
  readonly url: string
  readonly ca: string
  readonly method?: 'GET' | 'POST'
  readonly headers?: Record<string, string>
  readonly body?: unknown
  readonly hostnameOverride?: string
}): Promise<
  { readonly status: number; readonly headers: Record<string, string | string[] | undefined>; readonly text: string }
> {
  const parsed = new URL(input.url)
  const payload = input.body !== undefined ? Buffer.from(JSON.stringify(input.body), 'utf8') : undefined
  return await new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        protocol: 'https:',
        hostname: input.hostnameOverride ?? parsed.hostname,
        port: Number(parsed.port),
        path: `${parsed.pathname}${parsed.search}`,
        method: input.method ?? (payload ? 'POST' : 'GET'),
        ca: input.ca,
        rejectUnauthorized: true,
        headers: {
          ...input.headers,
          ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}),
        },
      },
      res => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    req.on('error', reject)
    req.end(payload)
  })
}

async function rawHttpRequest(input: {
  readonly url: string
  readonly method?: string
  readonly headers?: Record<string, string>
  readonly body?: string
}): Promise<
  { readonly status: number; readonly headers: Record<string, string | string[] | undefined>; readonly text: string }
> {
  const parsed = new URL(input.url)
  return await new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: `${parsed.pathname}${parsed.search}`,
        method: input.method ?? 'GET',
        headers: { host: parsed.host, ...input.headers },
      },
      res => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on(
          'end',
          () =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              text: Buffer.concat(chunks).toString('utf8'),
            }),
        )
      },
    )
    req.on('error', reject)
    req.end(input.body)
  })
}

describe('AGY Multi-Provider Local HTTPS Gateway & Protocol Translation', () => {
  it('generates 0600 loopback SAN TLS certs trusted for both 127.0.0.1 and localhost without keychain changes', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cx-agy-gw-tls-'))
    tempRoots.push(root)
    const configPath = path.join(root, 'config.json')
    await writeFile(configPath, JSON.stringify(createDefaultHomeConfig()), { mode: 0o600 })

    const gw: RunningAgyGatewayServer = await startAgyGatewayServer({
      profileRoot: path.join(root, 'profile'),
      profileId: 'default',
      configPath,
      environment: { HOME: root, CORDISX_HOME: root },
      loadCatalog: async () => [],
    })
    closers.push(() => gw.close())

    if (process.platform !== 'win32') {
      expect((await stat(gw.tls.serverKeyPath)).mode & 0o777).toBe(0o600)
      expect((await stat(gw.binding.gatewayTokenFile)).mode & 0o777).toBe(0o600)
      expect((await stat(gw.binding.controlTokenFile)).mode & 0o777).toBe(0o600)
    }
    // The CA private key is never persisted after signing the leaf.
    await expect(access(path.join(gw.tls.directory, 'ca-key.pem'))).rejects.toThrow()

    const leaf = new X509Certificate(gw.tls.serverCertPem)
    const ca = new X509Certificate(gw.tls.caCertPem)
    // Critical loopback-only nameConstraints (2.5.29.30) on the profile CA.
    expect(ca.raw.includes(Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x1e]))).toBe(true)
    expect(leaf.verify(ca.publicKey)).toBe(true)
    expect(leaf.subjectAltName).toContain('IP Address:127.0.0.1')
    expect(leaf.subjectAltName).toContain('DNS:localhost')

    // Verify strict TLS verification succeeds against both 127.0.0.1 and localhost.
    const byIp = await httpsJsonRequest({
      url: `${gw.binding.gatewayUrl}/healthz`,
      ca: gw.tls.caCertPem,
    })
    expect(byIp.status).toBe(200)
    expect(JSON.parse(byIp.text)).toMatchObject({ status: 'ok', profileId: 'default' })

    const byLocalhost = await httpsJsonRequest({
      url: `${gw.binding.gatewayUrl}/healthz`,
      ca: gw.tls.caCertPem,
      hostnameOverride: 'localhost',
    })
    expect(byLocalhost.status).toBe(200)

    const trustEnv = applyAgyTlsTrustEnvironment({ NO_PROXY: 'internal.corp' }, gw.tls)
    expect(trustEnv.AGY_LLM_GATEWAY_CA_CERT).toBe(gw.tls.caCertPath)
    expect(trustEnv.NODE_EXTRA_CA_CERTS).toBe(gw.tls.caCertPath)
    expect(trustEnv.SSL_CERT_FILE).toBe(gw.tls.combinedCaBundlePath)
    expect(trustEnv.NO_PROXY).toContain('127.0.0.1')
    expect(trustEnv.NO_PROXY).toContain('internal.corp')
  })

  it('aggregates providers, caps advertised models at <= 40 with cordisx/active first, and hot-switches live across OpenAI, Responses, Gemini, and Anthropic', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cx-agy-gw-multi-'))
    tempRoots.push(root)

    const receivedCalls: { provider: string; path: string; body: Record<string, unknown> }[] = []

    const upstream = await startMockHttpServer((req, res, bodyText) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const body = bodyText ? JSON.parse(bodyText) as Record<string, unknown> : {}

      if (url.pathname === '/deepseek/v1/chat/completions') {
        receivedCalls.push({ provider: 'deepseek', path: url.pathname, body })
        if (body.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write(
            `data: ${
              JSON.stringify({
                id: 'ds-1',
                object: 'chat.completion.chunk',
                choices: [{
                  index: 0,
                  delta: { role: 'assistant', content: 'Hello from DeepSeek!' },
                  finish_reason: null,
                }],
              })
            }\n\n`,
          )
          res.end('data: [DONE]\n\n')
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: 'ds-json',
          object: 'chat.completion',
          choices: [{
            index: 0,
            message: { role: 'assistant', content: `DeepSeek:${String(body.model)}` },
            finish_reason: 'stop',
          }],
        }))
        return
      }

      if (url.pathname === '/ark/v1/responses') {
        receivedCalls.push({ provider: 'fm-ark', path: url.pathname, body })
        if (body.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Ark ' })}\n\n`)
          res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'streamed!' })}\n\n`)
          res.write(`data: ${
            JSON.stringify({
              type: 'response.output_item.added',
              item: { id: 'fc_1', type: 'function_call', call_id: 'call_ark_1', name: 'lookup_doc', arguments: '' },
            })
          }\n\n`)
          res.write(`data: ${
            JSON.stringify({
              type: 'response.function_call_arguments.delta',
              item_id: 'fc_1',
              delta: '{"topic":"agy"}',
            })
          }\n\n`)
          res.end(`data: ${
            JSON.stringify({
              type: 'response.completed',
              response: { usage: { input_tokens: 12, output_tokens: 8 } },
            })
          }\n\n`)
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: 'resp_ark_1',
          output: [{
            type: 'message',
            content: [{ type: 'output_text', text: `ArkResponses:${String(body.model)}` }],
          }],
          usage: { input_tokens: 10, output_tokens: 5 },
        }))
        return
      }

      if (url.pathname.startsWith('/gemini/v1beta/models/')) {
        receivedCalls.push({ provider: 'gemini-svc', path: url.pathname, body })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          candidates: [{
            content: {
              role: 'model',
              parts: [
                { text: 'Gemini answer' },
                { functionCall: { name: 'run_check', args: { ok: true } } },
              ],
            },
          }],
          usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 4 },
        }))
        return
      }

      if (url.pathname === '/anthropic/v1/messages') {
        receivedCalls.push({ provider: 'claude-svc', path: url.pathname, body })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: 'msg_anth_1',
          content: [{ type: 'text', text: `Anthropic:${String(body.model)}` }],
          usage: { input_tokens: 9, output_tokens: 6 },
        }))
        return
      }

      if (url.pathname === '/openrouter/v1/chat/completions') {
        receivedCalls.push({ provider: 'openrouter', path: url.pathname, body })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: 'or-250',
          object: 'chat.completion',
          choices: [{
            index: 0,
            message: { role: 'assistant', content: `OpenRouter:${String(body.model)}` },
            finish_reason: 'stop',
          }],
        }))
        return
      }

      res.writeHead(404)
      res.end('not found')
    })

    // Build a huge 320-model OpenRouter catalog plus DeepSeek, Ark (Responses), Gemini, and Anthropic!
    const openRouterModels = Array.from({ length: 320 }, (_, i) => `vendor/model-${i + 1}`)
    const configPath = path.join(root, 'config.json')
    await writeFile(
      configPath,
      JSON.stringify({
        ...createDefaultHomeConfig(),
        providers: [
          {
            id: 'fm-ark',
            kind: 'model-service',
            displayName: '字节云方舟（fakemodel）',
            baseUrl: `${upstream.origin}/ark/v1`,
            apiKeyEnv: 'TEST_KEY',
            protocols: ['openai-responses'],
            models: { codex: ['glm-5.1', 'kimi-k2.5'] },
          },
          {
            id: 'deepseek',
            kind: 'model-service',
            displayName: 'deepseek',
            baseUrl: `${upstream.origin}/deepseek/v1`,
            apiKeyEnv: 'TEST_KEY',
            protocols: ['openai-completions'],
            models: { agy: ['deepseek-chat', 'deepseek-reasoner'] },
          },
          {
            id: 'gemini-svc',
            kind: 'model-service',
            displayName: 'Google Gemini',
            baseUrl: `${upstream.origin}/gemini/v1beta`,
            apiKeyEnv: 'TEST_KEY',
            protocols: ['google-generative-ai'],
            models: { agy: ['gemini-2.5-pro'] },
          },
          {
            id: 'claude-svc',
            kind: 'model-service',
            displayName: 'Claude Gateway',
            baseUrl: `${upstream.origin}/anthropic/v1`,
            apiKeyEnv: 'TEST_KEY',
            protocols: ['anthropic-messages'],
            models: { claude: ['claude-sonnet-4-5'] },
          },
          {
            id: 'openrouter',
            kind: 'model-service',
            displayName: 'OpenRouter',
            baseUrl: `${upstream.origin}/openrouter/v1`,
            apiKeyEnv: 'TEST_KEY',
            protocols: ['openai-completions'],
            models: { agy: openRouterModels },
          },
        ],
        environmentVariables: [{ name: 'TEST_KEY', value: 'SECRET_UPSTREAM_KEY', enabled: true }],
      }),
      { mode: 0o600 },
    )

    const services = await loadAggregatedAgyCatalog({
      configPath,
      profileId: 'default',
      environment: { HOME: root, CORDISX_HOME: root },
    })
    expect(services.map(s => s.id)).toEqual(['fm-ark', 'deepseek', 'gemini-svc', 'claude-svc', 'openrouter'])
    expect(services.find(s => s.id === 'fm-ark')?.displayName).toBe('字节云方舟（fakemodel）')
    expect(services.find(s => s.id === 'openrouter')?.brand).toBe('openrouter')

    const advertised = buildAdvertisedAgyGatewayModels(services, { serviceId: 'fm-ark', modelId: 'glm-5.1' })
    expect(advertised[0]).toBe(CORDISX_ACTIVE_GATEWAY_MODEL)
    expect(advertised.length).toBeLessThanOrEqual(MAX_ADVERTISED_GATEWAY_MODELS)

    // Mock Web Manager sending strict X-Frame-Options: DENY + frame-ancestors 'none'
    const mockManager = await startMockHttpServer((_req, res) => {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'x-frame-options': 'DENY',
        'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
      })
      res.end('<!doctype html><title>Mock CordisX Manager</title><div id="mgr">Ready</div>')
    })

    const gw = await startAgyGatewayServer({
      profileRoot: path.join(root, 'profile'),
      profileId: 'default',
      configPath,
      environment: { HOME: root, CORDISX_HOME: root },
      initialServiceId: 'fm-ark',
      initialModelId: 'glm-5.1',
      getWebOrigin: () => mockManager.origin,
    })
    closers.push(() => gw.close())

    const authHeader = { authorization: `Bearer ${gw.gatewayToken}` }

    // 1. Default `cordisx/active` routes to `fm-ark` (OpenAI Responses -> translated to Chat Completions SSE + tool calls!)
    const arkStream = await httpsJsonRequest({
      url: `${gw.binding.gatewayUrl}/v1/chat/completions`,
      ca: gw.tls.caCertPem,
      headers: authHeader,
      body: {
        model: 'cordisx/active',
        stream: true,
        messages: [
          { role: 'system', content: 'Be concise.' },
          { role: 'user', content: 'Test Ark streaming' },
        ],
        tools: [{ type: 'function', function: { name: 'lookup_doc', parameters: { type: 'object' } } }],
      },
    })
    expect(arkStream.status).toBe(200)
    expect(arkStream.text).toContain('"content":"Ark "')
    expect(arkStream.text).toContain('"content":"streamed!"')
    expect(arkStream.text).toContain('"name":"lookup_doc"')
    expect(arkStream.text).toContain('{\\"topic\\":\\"agy\\"}')
    expect(arkStream.text).toContain('data: [DONE]')
    expect(receivedCalls.at(-1)?.body).toMatchObject({
      model: 'glm-5.1',
      instructions: 'Be concise.',
    })

    // 2. Live hot-switch via control API to `deepseek/deepseek-reasoner` WITHOUT restarting gateway!
    const ctlSwitch = await httpsJsonRequest({
      url: `${gw.binding.gatewayUrl}/cordisx/agy/v1/provider`,
      ca: gw.tls.caCertPem,
      headers: { authorization: `Bearer ${gw.controlToken}` },
      body: { serviceId: 'deepseek', modelId: 'deepseek-reasoner' },
    })
    expect(ctlSwitch.status).toBe(200)
    expect(JSON.parse(ctlSwitch.text).active).toMatchObject({
      serviceId: 'deepseek',
      modelId: 'deepseek-reasoner',
    })

    const dsResp = await httpsJsonRequest({
      url: `${gw.binding.gatewayUrl}/v1/chat/completions`,
      ca: gw.tls.caCertPem,
      headers: authHeader,
      body: {
        model: 'cordisx/active',
        stream: false,
        messages: [{ role: 'user', content: 'Ping DeepSeek' }],
      },
    })
    expect(dsResp.status).toBe(200)
    expect(JSON.parse(dsResp.text).choices[0].message.content).toBe('DeepSeek:deepseek-reasoner')

    // 3. Hot-switch to Gemini (`google-generative-ai`) and verify tool_calls translation!
    await gw.setActiveProvider({ serviceId: 'gemini-svc', modelId: 'gemini-2.5-pro' })
    const geminiResp = await httpsJsonRequest({
      url: `${gw.binding.gatewayUrl}/v1/chat/completions`,
      ca: gw.tls.caCertPem,
      headers: authHeader,
      body: {
        model: 'cordisx/active',
        messages: [{ role: 'user', content: 'Check Gemini' }],
      },
    })
    expect(geminiResp.status).toBe(200)
    const geminiChat = JSON.parse(geminiResp.text)
    expect(geminiChat.choices[0].message.content).toBe('Gemini answer')
    expect(geminiChat.choices[0].message.tool_calls[0].function).toMatchObject({
      name: 'run_check',
      arguments: '{"ok":true}',
    })

    // 4. Hot-switch to Anthropic (`anthropic-messages`)!
    await gw.setActiveProvider({ serviceId: 'claude-svc', modelId: 'claude-sonnet-4-5' })
    const anthResp = await httpsJsonRequest({
      url: `${gw.binding.gatewayUrl}/v1/chat/completions`,
      ca: gw.tls.caCertPem,
      headers: authHeader,
      body: {
        model: 'cordisx/active',
        messages: [{ role: 'user', content: 'Hello Claude' }],
      },
    })
    expect(anthResp.status).toBe(200)
    expect(JSON.parse(anthResp.text).choices[0].message.content).toBe('Anthropic:claude-sonnet-4-5')

    // 5. Direct `<serviceId>/<modelId>` routing works even for OpenRouter model #250 (outside the 40-item advertised cap)!
    const or250 = await httpsJsonRequest({
      url: `${gw.binding.gatewayUrl}/v1/chat/completions`,
      ca: gw.tls.caCertPem,
      headers: authHeader,
      body: {
        model: 'openrouter/vendor/model-250',
        messages: [{ role: 'user', content: 'Route unadvertised tail model' }],
      },
    })
    expect(or250.status).toBe(200)
    expect(JSON.parse(or250.text).choices[0].message.content).toBe('OpenRouter:vendor/model-250')

    // 6. Inbound GenAI wire protocol (`/v1beta/models/cordisx%2Factive:generateContent`) translates cleanly!
    const inboundGenAi = await httpsJsonRequest({
      url: `${gw.binding.gatewayUrl}/v1beta/models/${encodeURIComponent('deepseek/deepseek-chat')}:generateContent`,
      ca: gw.tls.caCertPem,
      headers: { 'x-goog-api-key': gw.gatewayToken },
      body: {
        contents: [{ role: 'user', parts: [{ text: 'GenAI wire inbound' }] }],
      },
    })
    expect(inboundGenAi.status).toBe(200)
    expect(JSON.parse(inboundGenAi.text).candidates[0].content.parts[0].text).toBe('DeepSeek:deepseek-chat')

    // 7. Capability-gated loopback Web Manager embed proxy.
    const state = await gw.getState()
    expect(state.embedToken.length).toBeGreaterThanOrEqual(24)
    gw.allowEmbedFrameAncestor('http://127.0.0.1:43123/hub')
    const embedBase = gw.binding.embedHttpOrigin
    const tokenUrl = `${embedBase}/manager/plugins?__cx_embed=${encodeURIComponent(state.embedToken)}`

    const embedRes = await rawHttpRequest({ url: tokenUrl, headers: { 'sec-fetch-site': 'same-site' } })
    expect(embedRes.status).toBe(200)
    expect(embedRes.headers['x-frame-options']).toBeUndefined()
    const csp = String(embedRes.headers['content-security-policy'])
    expect(csp).toContain("frame-ancestors 'self' agy-mcp-app: http://127.0.0.1:43123")
    expect(csp).not.toMatch(/127\.0\.0\.1:\*|localhost:\*/u)
    expect(embedRes.text).toContain('Mock CordisX Manager')

    // Same-origin follow-ups from the proxied document need no token.
    const followUp = await rawHttpRequest({
      url: `${embedBase}/manager.css`,
      headers: { 'sec-fetch-site': 'same-origin' },
    })
    expect(followUp.status).toBe(200)

    // Missing token (cross-site page, typed URL, or non-browser without Sec-Fetch-Site).
    for (const headers of [{}, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'none' }]) {
      const res = await rawHttpRequest({ url: `${embedBase}/manager/plugins`, headers })
      expect(res.status).toBe(403)
      expect(res.text).toContain('EMBED_TOKEN_REQUIRED')
    }
    expect((await rawHttpRequest({ url: `${embedBase}/manager/plugins?__cx_embed=wrong` })).status).toBe(403)

    // DNS rebinding: a foreign Host never reaches the Manager, even with the token.
    const rebound = await rawHttpRequest({
      url: tokenUrl,
      headers: { host: `evil.example:${new URL(embedBase).port}` },
    })
    expect(rebound.status).toBe(403)
    expect(rebound.text).toContain('EMBED_HOST_DENIED')
    expect((await rawHttpRequest({ url: tokenUrl, headers: { host: `localhost:${new URL(embedBase).port}` } })).status)
      .toBe(403)

    // State-changing requests require this proxy's own Origin: absent or `null` is rejected.
    for (const headers of [{ 'sec-fetch-site': 'same-origin' }, { origin: 'null', 'sec-fetch-site': 'same-origin' }]) {
      const res = await rawHttpRequest({ url: tokenUrl, method: 'POST', headers, body: '{}' })
      expect(res.status).toBe(403)
      expect(res.text).toContain('EMBED_ORIGIN_REQUIRED')
    }
    for (const origin of ['https://evil.example', 'http://127.0.0.1:1', 'agy-mcp-app://cordisx']) {
      const res = await rawHttpRequest({ url: tokenUrl, method: 'POST', headers: { origin }, body: '{}' })
      expect(res.status).toBe(403)
      expect(res.text).toContain('EMBED_ORIGIN_DENIED')
    }
    const sameOriginPost = await rawHttpRequest({
      url: `${embedBase}/api/echo`,
      method: 'POST',
      headers: { origin: embedBase, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: '{}',
    })
    expect(sameOriginPost.status).toBe(200)
  })
})
