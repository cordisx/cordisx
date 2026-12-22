import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  parseAgyGeminiModelPath,
  type RunningAgyAcpGatewayRelay,
  startAgyAcpGatewayRelay,
} from '../packages/cli/src/launcher/agy-acp-gateway-relay.js'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { createServiceCodexPlatform } from '../packages/cli/src/cli/service-codex-platform.js'
import { localPlatformRuntime } from '../packages/cli/src/providers/local-acp-provider.js'
import { ChannelAcpWorker } from '../packages/cli/src/launcher/channel-acp-worker.js'
import { AcpTransport } from '../packages/cli/src/launcher/acp-transport.js'
import { checkTerminalClient } from '../packages/cli/src/cli/terminal-client-check.js'
import { assertAgyGatewayPolicy } from '../packages/cli/src/cli/terminal-agy-policy.js'

vi.mock('../packages/cli/src/cli/terminal-client-check.js', () => ({
  checkTerminalClient: vi.fn(async () => '/synthetic-agy'),
}))
vi.mock('../packages/cli/src/cli/terminal-agy-policy.js', () => ({
  assertAgyGatewayPolicy: vi.fn(async () => {}),
}))
vi.mock('../packages/cli/src/launcher/channel-agy-native.js', async importOriginal => ({
  ...await importOriginal<typeof import('../packages/cli/src/launcher/channel-agy-native.js')>(),
  probeAgyNativeModels: async () => ({
    models: [{ id: 'native-gemini', label: 'Native Gemini' }],
    defaultModelId: 'native-gemini',
  }),
}))

interface CapturedRequest {
  readonly method: string
  readonly url: string
  readonly headers: IncomingMessage['headers']
  readonly body: Record<string, unknown>
}

const SLASH_MODEL = 'fm-27301c28f5518f61aa8099a3/aiden/aiden-fengzili-4188/gemini-4-neon'
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch(() => undefined)
  }
  vi.restoreAllMocks()
})

async function startMockUpstream(
  handler: (req: CapturedRequest, res: ServerResponse) => void | Promise<void>,
): Promise<{ readonly baseUrl: string; readonly requests: CapturedRequest[] }> {
  const requests: CapturedRequest[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      const body = text.trim() ? JSON.parse(text) as Record<string, unknown> : {}
      const captured: CapturedRequest = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: req.headers,
        body,
      }
      requests.push(captured)
      void Promise.resolve(handler(captured, res))
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const port = (server.address() as { port: number }).port
  cleanups.push(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  return { baseUrl: `http://127.0.0.1:${port}`, requests }
}

async function startRelay(
  input: Parameters<typeof startAgyAcpGatewayRelay>[0],
): Promise<RunningAgyAcpGatewayRelay> {
  const relay = await startAgyAcpGatewayRelay(input)
  cleanups.push(() => relay.close())
  return relay
}

function parseGeminiSse(text: string): Record<string, unknown>[] {
  return text
    .split(/\r?\n\r?\n/u)
    .map(block =>
      block
        .split(/\r?\n/u)
        .filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trimStart())
        .join('\n')
        .trim()
    )
    .filter(Boolean)
    .map(raw => JSON.parse(raw) as Record<string, unknown>)
}

const sampleGeminiRequest = {
  systemInstruction: { parts: [{ text: 'Be concise.' }] },
  contents: [{ role: 'user', parts: [{ text: 'Read README.md' }] }],
  tools: [{
    functionDeclarations: [{
      name: 'read_file',
      description: 'Read a file from disk',
      parameters: {
        type: 'OBJECT',
        properties: {
          Path: { type: 'STRING', description: 'Absolute file path' },
          EndLine: { type: 'INTEGER' },
        },
        required: ['Path'],
      },
    }],
  }],
  generationConfig: { temperature: 0.2, maxOutputTokens: 1024 },
}

describe('parseAgyGeminiModelPath', () => {
  it('extracts model IDs with raw slashes and percent-encoded slashes cleanly', () => {
    expect(parseAgyGeminiModelPath('/v1beta/models/gemini-2.5-pro:generateContent')).toEqual({
      modelId: 'gemini-2.5-pro',
      action: 'generateContent',
    })
    expect(parseAgyGeminiModelPath(`/v1beta/models/${SLASH_MODEL}:streamGenerateContent`)).toEqual({
      modelId: SLASH_MODEL,
      action: 'streamGenerateContent',
    })
    expect(
      parseAgyGeminiModelPath(`/v1beta/models/${encodeURIComponent(SLASH_MODEL)}:streamGenerateContent`),
    ).toEqual({
      modelId: SLASH_MODEL,
      action: 'streamGenerateContent',
    })
    expect(parseAgyGeminiModelPath('/v1beta/models/%E0%A4%A:generateContent')).toBeUndefined()
    expect(parseAgyGeminiModelPath('/v1beta/models/gemini:unknownAction')).toBeUndefined()
  })
})

describe('startAgyAcpGatewayRelay', () => {
  it('translates Gemini generateContent & streamGenerateContent to openai-responses with slash model IDs', async () => {
    const upstream = await startMockUpstream((req, res) => {
      if (req.body.stream === true) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        res.write(
          `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Hello ' })}\n\n`,
        )
        res.write(
          `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'world' })}\n\n`,
        )
        res.write(
          `data: ${
            JSON.stringify({
              type: 'response.output_item.added',
              item: { id: 'item_1', call_id: 'call_1', type: 'function_call', name: 'read_file', arguments: '' },
            })
          }\n\n`,
        )
        res.write(
          `data: ${
            JSON.stringify({
              type: 'response.function_call_arguments.delta',
              item_id: 'item_1',
              delta: '{"Path":"/README.md"}',
            })
          }\n\n`,
        )
        res.write(
          `data: ${
            JSON.stringify({
              type: 'response.completed',
              response: { usage: { input_tokens: 12, output_tokens: 8 } },
            })
          }\n\n`,
        )
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'resp_1',
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'Done!' }] }],
        usage: { input_tokens: 5, output_tokens: 3 },
      }))
    })

    const relay = await startRelay({
      protocol: 'openai-responses',
      baseUrl: `${upstream.baseUrl}/v1`,
      apiKey: 'upstream-secret-token',
      headers: { 'x-custom-trace': 'fm-trace-1' },
      allowedModels: [SLASH_MODEL],
    })

    // 1. Streaming request with raw slashes in URL path (matching live `agy 1.5.28` wire format)
    const streamRes = await fetch(`${relay.baseUrl}/v1beta/models/${SLASH_MODEL}:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${relay.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(sampleGeminiRequest),
    })
    expect(streamRes.status).toBe(200)
    const frames = parseGeminiSse(await streamRes.text())
    const texts = frames.flatMap(frame =>
      ((frame.candidates as { content?: { parts?: { text?: string }[] } }[]) ?? [])
        .flatMap(c => (c.content?.parts ?? []).map(p => p.text).filter(Boolean))
    )
    expect(texts.join('')).toBe('Hello world')
    const terminal = frames.at(-1)!
    expect(terminal).toMatchObject({
      candidates: [{
        content: {
          role: 'model',
          parts: [{ functionCall: { name: 'read_file', args: { Path: '/README.md' } } }],
        },
        finishReason: 'STOP',
      }],
      usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 8, totalTokenCount: 20 },
    })

    // Verify upstream received normalized lowercase JSON schema, exact slash model, auth, and custom headers
    expect(upstream.requests[0]!.url).toBe('/v1/responses')
    expect(upstream.requests[0]!.headers.authorization).toBe('Bearer upstream-secret-token')
    expect(upstream.requests[0]!.headers['x-custom-trace']).toBe('fm-trace-1')
    expect(upstream.requests[0]!.body.model).toBe(SLASH_MODEL)
    expect(upstream.requests[0]!.body.tools).toEqual([{
      type: 'function',
      name: 'read_file',
      description: 'Read a file from disk',
      parameters: {
        type: 'object',
        properties: {
          Path: { type: 'string', description: 'Absolute file path' },
          EndLine: { type: 'integer' },
        },
        required: ['Path'],
      },
    }])

    // 2. Non-streaming request with percent-encoded slashes
    const unaryRes = await fetch(
      `${relay.baseUrl}/v1beta/models/${encodeURIComponent(SLASH_MODEL)}:generateContent`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${relay.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'ping' }] }] }),
      },
    )
    expect(unaryRes.status).toBe(200)
    expect(await unaryRes.json()).toMatchObject({
      candidates: [{ content: { role: 'model', parts: [{ text: 'Done!' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3, totalTokenCount: 8 },
    })
  })

  it('translates Gemini requests to openai-completions (streaming + non-streaming)', async () => {
    const upstream = await startMockUpstream((req, res) => {
      if (req.body.stream === true) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        res.write(
          `data: ${
            JSON.stringify({
              choices: [{ index: 0, delta: { role: 'assistant', content: 'DeepSeek ' }, finish_reason: null }],
            })
          }\n\n`,
        )
        res.write(
          `data: ${
            JSON.stringify({
              choices: [{ index: 0, delta: { content: 'OK' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
            })
          }\n\n`,
        )
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        choices: [{ index: 0, message: { role: 'assistant', content: 'Unary chat' }, finish_reason: 'stop' }],
      }))
    })

    const relay = await startRelay({
      protocol: 'openai-completions',
      baseUrl: upstream.baseUrl,
      apiKey: 'deepseek-secret',
      allowedModels: ['deepseek-chat'],
    })

    const streamRes = await fetch(`${relay.baseUrl}/v1beta/models/deepseek-chat:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { authorization: `Bearer ${relay.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    })
    expect(streamRes.status).toBe(200)
    const frames = parseGeminiSse(await streamRes.text())
    const text = frames.flatMap(f =>
      ((f.candidates as { content?: { parts?: { text?: string }[] } }[]) ?? [])
        .flatMap(c => (c.content?.parts ?? []).map(p => p.text).filter(Boolean))
    ).join('')
    expect(text).toBe('DeepSeek OK')
    expect(frames.at(-1)).toMatchObject({
      candidates: [{ finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 2, totalTokenCount: 9 },
    })
    expect(upstream.requests[0]!.url).toBe('/v1/chat/completions')

    const unaryRes = await fetch(`${relay.baseUrl}/v1beta/models/deepseek-chat:generateContent`, {
      method: 'POST',
      headers: { authorization: `Bearer ${relay.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    })
    expect(unaryRes.status).toBe(200)
    expect(await unaryRes.json()).toMatchObject({
      candidates: [{ content: { role: 'model', parts: [{ text: 'Unary chat' }] }, finishReason: 'STOP' }],
    })
  })

  it('translates Gemini requests to anthropic-messages (streaming + non-streaming)', async () => {
    const upstream = await startMockUpstream((req, res) => {
      if (req.body.stream === true) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        res.write(
          `data: ${
            JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Claude ' } })
          }\n\n`,
        )
        res.write(
          `data: ${
            JSON.stringify({
              type: 'content_block_start',
              index: 1,
              content_block: { type: 'tool_use', id: 'toolu_1', name: 'read_file' },
            })
          }\n\n`,
        )
        res.write(
          `data: ${
            JSON.stringify({
              type: 'content_block_delta',
              index: 1,
              delta: { type: 'input_json_delta', partial_json: '{"Path":"/a.ts"}' },
            })
          }\n\n`,
        )
        res.write(`data: ${JSON.stringify({ type: 'message_stop' })}\n\n`)
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'msg_1',
        content: [{ type: 'text', text: 'Anthropic unary' }],
        usage: { input_tokens: 4, output_tokens: 2 },
      }))
    })

    const relay = await startRelay({
      protocol: 'anthropic-messages',
      baseUrl: upstream.baseUrl,
      apiKey: 'anthropic-secret',
      allowedModels: ['claude-sonnet-4'],
    })

    const streamRes = await fetch(`${relay.baseUrl}/v1beta/models/claude-sonnet-4:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { authorization: `Bearer ${relay.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify(sampleGeminiRequest),
    })
    expect(streamRes.status).toBe(200)
    const frames = parseGeminiSse(await streamRes.text())
    expect(frames[0]).toMatchObject({
      candidates: [{ content: { role: 'model', parts: [{ text: 'Claude ' }] } }],
    })
    expect(frames.at(-1)).toMatchObject({
      candidates: [{
        content: {
          role: 'model',
          parts: [{ functionCall: { name: 'read_file', args: { Path: '/a.ts' } } }],
        },
        finishReason: 'STOP',
      }],
    })
    expect(upstream.requests[0]!.url).toBe('/v1/messages')
    expect(upstream.requests[0]!.headers['x-api-key']).toBe('anthropic-secret')
    expect(upstream.requests[0]!.headers['anthropic-version']).toBe('2023-06-01')

    const unaryRes = await fetch(`${relay.baseUrl}/v1beta/models/claude-sonnet-4:generateContent`, {
      method: 'POST',
      headers: { authorization: `Bearer ${relay.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    })
    expect(unaryRes.status).toBe(200)
    expect(await unaryRes.json()).toMatchObject({
      candidates: [{ content: { role: 'model', parts: [{ text: 'Anthropic unary' }] }, finishReason: 'STOP' }],
    })
  })

  it('enforces auth, model allowlist, no-redirect, and redacts upstream secrets on error', async () => {
    const upstream = await startMockUpstream((req, res) => {
      if (req.body.model === 'redirect-model') {
        res.writeHead(302, { location: 'https://evil.example/steal' }).end()
        return
      }
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'bad secret upstream-secret-never-leak' }))
    })
    const relay = await startRelay({
      protocol: 'openai-completions',
      baseUrl: upstream.baseUrl,
      apiKey: 'upstream-secret-never-leak',
      allowedModels: ['allowed-model', 'redirect-model'],
    })

    const unauth = await fetch(`${relay.baseUrl}/v1beta/models/allowed-model:generateContent`, {
      method: 'POST',
      body: JSON.stringify({}),
    })
    expect(unauth.status).toBe(401)

    const forbidden = await fetch(`${relay.baseUrl}/v1beta/models/other-model:generateContent`, {
      method: 'POST',
      headers: { authorization: `Bearer ${relay.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(forbidden.status).toBe(403)
    expect(upstream.requests).toHaveLength(0)

    const upstreamErr = await fetch(`${relay.baseUrl}/v1beta/models/allowed-model:generateContent`, {
      method: 'POST',
      headers: { authorization: `Bearer ${relay.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    })
    expect(upstreamErr.status).toBe(401)
    const errText = await upstreamErr.text()
    expect(errText).not.toContain('upstream-secret-never-leak')

    const redirectErr = await fetch(`${relay.baseUrl}/v1beta/models/redirect-model:generateContent`, {
      method: 'POST',
      headers: { authorization: `Bearer ${relay.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    })
    expect(redirectErr.status).toBe(502)

    await relay.close()
    await expect(
      fetch(`${relay.baseUrl}/v1beta/models/allowed-model:generateContent`, {
        method: 'POST',
        headers: { authorization: `Bearer ${relay.apiKey}` },
      }),
    ).rejects.toThrow()
  })
})

describe('ChannelAcpWorker AGY relay wiring and Platform catalog exposure', () => {
  it('starts a scoped relay for non-Gemini AGY services, isolates upstream secrets, and closes on exit', async () => {
    vi.mocked(checkTerminalClient).mockResolvedValue('/synthetic-agy')
    vi.mocked(assertAgyGatewayPolicy).mockResolvedValue()
    let capturedEnv: NodeJS.ProcessEnv | undefined
    const closeTransport = vi.fn(async () => {})
    const startSpy = vi.spyOn(AcpTransport, 'start').mockImplementation(async options => {
      capturedEnv = { ...options.env }
      return {
        transport: {
          request: vi.fn(),
          notify: vi.fn(),
          close: closeTransport,
          closed: new Promise<void>(() => {}),
        } as unknown as AcpTransport,
        initialization: { protocolVersion: 1, agentCapabilities: {} },
      }
    })
    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'resp_worker',
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'Worker OK' }] }],
      }))
    })
    const config = {
      ...createDefaultHomeConfig(),
      providers: [{
        id: 'fm-aiden',
        kind: 'model-service' as const,
        displayName: 'Aiden (FakeModel)',
        baseUrl: `${upstream.baseUrl}/v1`,
        apiKeyEnv: 'FM_AIDEN_KEY',
        protocols: ['openai-responses' as const],
        models: { agy: [SLASH_MODEL] },
      }],
      environmentVariables: [{ name: 'FM_AIDEN_KEY', value: 'upstream-worker-secret', enabled: true }],
    }

    const worker = await ChannelAcpWorker.start({
      runtime: 'agy',
      config,
      providerId: 'fm-aiden',
      model: SLASH_MODEL,
      cwd: process.cwd(),
      env: { PATH: '/usr/bin', HOME: os.tmpdir() },
      handlers: { update: () => {} },
    })

    expect(startSpy).toHaveBeenCalledOnce()
    expect(capturedEnv?.AGY_LLM_GATEWAY_WIRE_PROTOCOL).toBe('genai')
    expect(capturedEnv?.AGY_LLM_GATEWAY_MODELS).toBe(SLASH_MODEL)
    expect(capturedEnv?.AGY_LLM_GATEWAY_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u)
    expect(capturedEnv?.AGY_LLM_GATEWAY_API_KEY).toMatch(/^cx_agy_acp_/u)
    expect(JSON.stringify(capturedEnv)).not.toContain('upstream-worker-secret')

    // Verify the live relay serves requests for the scoped model
    const relayCheck = await fetch(
      `${capturedEnv!.AGY_LLM_GATEWAY_URL}/v1beta/models/${SLASH_MODEL}:generateContent`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${capturedEnv!.AGY_LLM_GATEWAY_API_KEY}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hello' }] }] }),
      },
    )
    expect(relayCheck.status).toBe(200)
    expect(await relayCheck.json()).toMatchObject({
      candidates: [{ content: { role: 'model', parts: [{ text: 'Worker OK' }] } }],
    })

    await worker.close()
    expect(closeTransport).toHaveBeenCalledOnce()
    await expect(
      fetch(`${capturedEnv!.AGY_LLM_GATEWAY_URL}/v1beta/models/${SLASH_MODEL}:generateContent`, { method: 'POST' }),
    ).rejects.toThrow()
  })

  it('exposes managed (fm-aiden, aiden) and shared non-Gemini (deepseek, openrouter) services under runtimeId agy', async () => {
    vi.mocked(checkTerminalClient).mockResolvedValue('/synthetic-agy')
    vi.mocked(assertAgyGatewayPolicy).mockResolvedValue()
    const root = await mkdtemp(path.join(os.tmpdir(), 'cx-agy-catalog-bridge-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const configPath = path.join(root, 'config.json')
    await writeFile(
      configPath,
      JSON.stringify({
        ...createDefaultHomeConfig(),
        providers: [
          {
            id: 'deepseek',
            kind: 'model-service',
            displayName: 'DeepSeek',
            baseUrl: 'https://api.deepseek.com',
            apiKeyEnv: 'DEEPSEEK_API_KEY',
            protocols: ['openai-completions', 'anthropic-messages'],
            models: { shared: ['deepseek-chat'] },
          },
          {
            id: 'openrouter',
            kind: 'model-service',
            displayName: 'OpenRouter',
            baseUrl: 'https://openrouter.ai/api/v1',
            apiKeyEnv: 'OPENROUTER_API_KEY',
            protocols: ['openai-responses', 'anthropic-messages'],
            runtimeProtocols: { dsh: 'openai-responses' },
            models: { shared: ['anthropic/claude-sonnet-4'] },
          },
        ],
        environmentVariables: [
          { name: 'DEEPSEEK_API_KEY', value: 'synthetic-deepseek-key', enabled: true },
          { name: 'OPENROUTER_API_KEY', value: 'synthetic-openrouter-key', enabled: true },
        ],
      }),
    )

    const platform = createServiceCodexPlatform({
      backend: { models: async () => ({ providers: [] }), nativeRequest: vi.fn() as never },
      stateDirectory: root,
      generation: 'agy-bridge-test',
      localRuntime: localPlatformRuntime('default', configPath, root),
      localRuntimeConfigPath: configPath,
      localRuntimeEnvironment: process.env,
      managedRuntime: {
        owns: id => id === 'fm-aiden' || id === 'aiden',
        catalog: async () => [
          { providerId: 'fm-aiden', title: 'Aiden (FakeModel)', models: [{ id: SLASH_MODEL, label: 'gemini-4-neon' }] },
          { providerId: 'aiden', title: 'Aiden', models: [{ id: 'gpt-6.1-sol', label: 'GPT 6.1 Sol' }] },
        ],
        connect: vi.fn(async () => ({
          baseUrl: 'http://127.0.0.1:19999/v1',
          headers: { authorization: 'Bearer synthetic-managed-key' },
          protocols: ['openai-responses'],
          dispose: vi.fn(),
        })),
      },
    })
    cleanups.push(() => platform.close())

    const listed = await platform.listRuntimeTargets!()
    expect(listed.ok).toBe(true)
    if (!listed.ok) throw new Error('expected ok')

    const agyTargets = listed.value.targets.filter(t => t.runtimeId === 'agy')
    expect(agyTargets).toEqual(expect.arrayContaining([
      expect.objectContaining({
        runtimeId: 'agy',
        serviceId: 'native:agy',
        model: expect.objectContaining({ ref: { providerId: 'agy-local', modelId: 'native-gemini' } }),
      }),
      expect.objectContaining({
        runtimeId: 'agy',
        serviceId: 'fm-aiden',
        serviceLabel: 'Aiden (FakeModel)',
        model: expect.objectContaining({ ref: { providerId: 'acp-agy-fm-aiden', modelId: SLASH_MODEL } }),
      }),
      expect.objectContaining({
        runtimeId: 'agy',
        serviceId: 'aiden',
        serviceLabel: 'Aiden',
        model: expect.objectContaining({ ref: { providerId: 'acp-agy-aiden', modelId: 'gpt-6.1-sol' } }),
      }),
      expect.objectContaining({
        runtimeId: 'agy',
        serviceId: 'deepseek',
        serviceLabel: 'DeepSeek',
        model: expect.objectContaining({ ref: { providerId: 'acp-agy-deepseek', modelId: 'deepseek-chat' } }),
      }),
      expect.objectContaining({
        runtimeId: 'agy',
        serviceId: 'openrouter',
        serviceLabel: 'OpenRouter',
        model: expect.objectContaining({
          ref: { providerId: 'acp-agy-openrouter', modelId: 'anthropic/claude-sonnet-4' },
        }),
      }),
    ]))
    expect(JSON.stringify(listed)).not.toMatch(/synthetic-deepseek-key|synthetic-openrouter-key|synthetic-managed-key/u)
  })

  it('injects reasoningEffort across openai-completions, openai-responses, anthropic-messages, and google-generative-ai', async () => {
    const capture = async (
      protocol: 'openai-completions' | 'openai-responses' | 'anthropic-messages' | 'google-generative-ai',
      reasoningEffort: string,
    ) => {
      const upstream = await startMockUpstream((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        if (protocol === 'openai-completions') {
          res.end(
            JSON.stringify({
              id: 'c1',
              object: 'chat.completion',
              created: 1,
              model: SLASH_MODEL,
              choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            }),
          )
        } else if (protocol === 'openai-responses') {
          res.end(
            JSON.stringify({
              id: 'r1',
              created_at: 1,
              output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
            }),
          )
        } else if (protocol === 'anthropic-messages') {
          res.end(JSON.stringify({ id: 'm1', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }))
        } else {
          res.end(
            JSON.stringify({
              candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
            }),
          )
        }
      })
      const relay = await startRelay({
        protocol,
        baseUrl: upstream.baseUrl,
        apiKey: 'synthetic-key',
        allowedModels: [SLASH_MODEL],
        reasoningEffort,
      })
      const res = await fetch(`${relay.baseUrl}/v1beta/models/${encodeURIComponent(SLASH_MODEL)}:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': relay.apiKey },
        body: JSON.stringify(sampleGeminiRequest),
      })
      expect(res.status).toBe(200)
      return upstream.requests[0]!.body
    }

    const completionsBody = await capture('openai-completions', 'high')
    expect(completionsBody.reasoning_effort).toBe('high')

    const responsesBody = await capture('openai-responses', 'xhigh')
    expect(responsesBody.reasoning).toEqual({ effort: 'xhigh' })

    const anthropicBody = await capture('anthropic-messages', 'xhigh')
    expect(anthropicBody.output_config).toEqual({ effort: 'max' })

    const geminiHighBody = await capture('google-generative-ai', 'high')
    expect((geminiHighBody.generationConfig as { thinkingConfig?: unknown })?.thinkingConfig).toEqual({
      thinkingLevel: 'HIGH',
    })

    const geminiNoneBody = await capture('google-generative-ai', 'none')
    expect((geminiNoneBody.generationConfig as { thinkingConfig?: unknown })?.thinkingConfig).toEqual({
      thinkingBudget: 0,
    })
  })
})
