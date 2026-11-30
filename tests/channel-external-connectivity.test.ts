import { afterEach, expect, it, vi } from 'vitest'
import { createDefaultHomeConfig, type HomeConfigProviderProtocol } from '../packages/cli/src/config/home-config.js'
import { channelExternalConnectivity } from '../packages/cli/src/launcher/channel-external-connectivity.js'
import type { ChannelExternalRuntime } from '../packages/cli/src/launcher/channel-external-records.js'

afterEach(() => vi.unstubAllGlobals())

it.each(
  [
    {
      runtime: 'claude-code',
      protocol: 'anthropic-messages',
      path: '/v1/v1/messages',
      body: { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'OK' }] },
    },
    {
      runtime: 'agy',
      protocol: 'google-generative-ai',
      path: '/v1beta/models/model:streamGenerateContent',
      body:
        'data: {"candidates":[{"content":{"parts":[{"text":"OK"}]}}]}\n\ndata: {"candidates":[{"finishReason":"STOP"}]}\n\n',
    },
    {
      runtime: 'dsh',
      protocol: 'google-generative-ai',
      path: '/v1beta/models/model:generateContent',
      body: { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'OK' }] } }] },
    },
    {
      runtime: 'dsh',
      protocol: 'anthropic-messages',
      path: '/v1/v1/messages',
      body: { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'OK' }] },
    },
    {
      runtime: 'dsh',
      protocol: 'openai-completions',
      path: '/v1/chat/completions',
      body: { choices: [{ message: { role: 'assistant', content: 'OK' } }] },
    },
    {
      runtime: 'dsh',
      protocol: 'openai-responses',
      path: '/v1/responses',
      body: { status: 'completed', model: 'model' },
    },
  ] as const,
)('probes $runtime with its selected $protocol protocol', async ({ runtime, protocol, path, body }) => {
  const fetch = vi.fn(async () =>
    typeof body === 'string'
      ? new Response(body, { headers: { 'content-type': 'text/event-stream' } })
      : Response.json(body)
  )
  vi.stubGlobal('fetch', fetch)
  const config = {
    ...createDefaultHomeConfig(),
    providers: [{
      id: 'chosen',
      kind: 'model-service' as const,
      displayName: 'Chosen',
      baseUrl: `https://fixture.example/${protocol === 'google-generative-ai' ? 'v1beta' : 'v1'}`,
      apiKeyEnv: 'CHOSEN_KEY',
      protocols: [protocol],
      models: { shared: ['model'] },
    }],
    environmentVariables: [
      { name: 'CHOSEN_KEY', value: 'selected-key', enabled: true },
      { name: 'OTHER_KEY', value: 'other-secret', enabled: true },
    ],
  }
  expect(
    await channelExternalConnectivity({
      runtime,
      config,
      environment: {},
      candidate: { providerId: 'chosen', model: 'model' },
    }),
  ).toBe('healthy')
  expect(fetch).toHaveBeenCalledOnce()
  const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit]
  expect(new URL(url).pathname).toBe(path)
  const headers = init.headers as Record<string, string>
  if (runtime === 'agy') expect(headers.authorization).toBe('Bearer selected-key')
  if (runtime === 'dsh' && protocol === 'google-generative-ai') expect(headers['x-goog-api-key']).toBe('selected-key')
  if (runtime === 'dsh' && protocol === 'anthropic-messages') expect(headers['x-api-key']).toBe('selected-key')
  expect(init.redirect).toBe('error')
  expect(JSON.stringify(init)).toContain('selected-key')
  expect(JSON.stringify(init)).not.toContain('other-secret')
  expect(JSON.stringify(init.body)).not.toContain('Channel message')
})

it('does not consider an unfinished AGY stream healthy', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('data: {"candidates":[{"content":{"parts":[{"text":"partial"}]}}]}\n\n')),
  )
  const config = {
    ...createDefaultHomeConfig(),
    providers: [{
      id: 'chosen',
      kind: 'model-service' as const,
      displayName: 'Chosen',
      baseUrl: 'https://fixture.example/v1beta',
      apiKeyEnv: 'KEY',
      protocols: ['google-generative-ai' as const],
      models: { shared: ['model'] },
    }],
    environmentVariables: [{ name: 'KEY', value: 'selected-key', enabled: true }],
  }
  expect(
    await channelExternalConnectivity({
      runtime: 'agy',
      config,
      environment: {},
      candidate: { providerId: 'chosen', model: 'model' },
    }),
  ).toBe('inconclusive')
})

it('requires a reported Gemini model version to match or have an explicit alias', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      new Response(
        'data: {"modelVersion":"other-model","candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"OK"}]}}]}\n\n',
      )
    ),
  )
  const service = {
    id: 'chosen',
    kind: 'model-service' as const,
    displayName: 'Chosen',
    baseUrl: 'https://fixture.example/v1beta',
    apiKeyEnv: 'KEY',
    protocols: ['google-generative-ai' as const],
    models: { shared: ['model'] },
  }
  const config = {
    ...createDefaultHomeConfig(),
    providers: [service],
    environmentVariables: [{ name: 'KEY', value: 'selected-key', enabled: true }],
  }
  const input = {
    runtime: 'agy' as const,
    config,
    environment: {},
    candidate: { providerId: 'chosen', model: 'model' },
  }
  expect(await channelExternalConnectivity(input)).toBe('inconclusive')
  expect(
    await channelExternalConnectivity({
      ...input,
      config: { ...config, providers: [{ ...service, responseModelAliases: { model: ['other-model'] } }] },
    }),
  ).toBe('healthy')
})

it('does not send a probe after the dispatch authority changes', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const config = {
    ...createDefaultHomeConfig(),
    providers: [{
      id: 'chosen',
      kind: 'model-service' as const,
      displayName: 'Chosen',
      baseUrl: 'https://fixture.example/v1',
      apiKeyEnv: 'KEY',
      protocols: ['openai-completions' as HomeConfigProviderProtocol],
      models: { shared: ['model'] },
    }],
    environmentVariables: [{ name: 'KEY', value: 'key', enabled: true }],
  }
  expect(
    await channelExternalConnectivity({
      runtime: 'dsh',
      config,
      environment: {},
      candidate: { providerId: 'chosen', model: 'model' },
      beforeRequest: async () => false,
    }),
  ).toBe('cancelled')
  expect(fetch).not.toHaveBeenCalled()
})

it.each(
  [
    { status: 401, body: '{}', result: 'unavailable' },
    { status: 503, body: '{}', result: 'unavailable' },
    { status: 404, body: '{}', result: 'inconclusive' },
    { status: 200, body: '{"choices":[]}', result: 'inconclusive' },
  ] as const,
)('does not treat an unproven response as healthy: $status', async ({ status, body, result }) => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status })))
  const config = {
    ...createDefaultHomeConfig(),
    providers: [{
      id: 'chosen',
      kind: 'model-service' as const,
      displayName: 'Chosen',
      baseUrl: 'https://fixture.example/v1',
      apiKeyEnv: 'KEY',
      protocols: ['openai-completions' as HomeConfigProviderProtocol],
      models: { shared: ['model'] },
    }],
    environmentVariables: [{ name: 'KEY', value: 'key', enabled: true }],
  }
  expect(
    await channelExternalConnectivity({
      runtime: 'dsh' as ChannelExternalRuntime,
      config,
      environment: {},
      candidate: { providerId: 'chosen', model: 'model' },
    }),
  ).toBe(result)
})
