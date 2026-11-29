import { beforeEach, expect, it, vi } from 'vitest'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ChannelAcpWorker } from '../packages/cli/src/launcher/channel-acp-worker.js'
import { checkTerminalClient } from '../packages/cli/src/cli/terminal-client-check.js'

vi.mock('../packages/cli/src/cli/terminal-client-check.js', () => ({ checkTerminalClient: vi.fn() }))
vi.mock('../packages/cli/src/cli/terminal-agy-policy.js', () => ({ assertAgyGatewayPolicy: vi.fn() }))

beforeEach(() => {
  vi.mocked(checkTerminalClient).mockReset().mockRejectedValue(new Error('fixture-stop'))
})

it.each([
  { runtime: 'claude-code' as const, protocol: 'anthropic-messages' as const },
  { runtime: 'agy' as const, protocol: 'google-generative-ai' as const },
  { runtime: 'dsh' as const, protocol: 'openai-completions' as const },
])('projects only the selected credentials to the $runtime executable', async ({ runtime, protocol }) => {
  const config = {
    ...createDefaultHomeConfig(),
    providers: [{
      id: 'chosen',
      kind: 'model-service' as const,
      displayName: 'Chosen',
      baseUrl: 'https://example.test',
      apiKeyEnv: 'CHOSEN_KEY',
      protocols: [protocol],
      models: { shared: ['model'] },
    }],
    environmentVariables: [
      { name: 'CHOSEN_KEY', value: 'selected-sentinel', enabled: true },
      { name: 'OTHER_PROVIDER_KEY', value: 'provider-sentinel', enabled: true },
      { name: 'CHANNEL_SECRET', value: 'channel-sentinel', enabled: true },
    ],
  }
  const env = {
    PATH: '/test/bin',
    HOME: '/test/home',
    HTTPS_PROXY: 'http://proxy.test',
    NODE_USE_ENV_PROXY: '1',
    NODE_OPTIONS: '--require unexpected-module',
    OTHER_PROVIDER_KEY: 'provider-sentinel',
    CHANNEL_SECRET: 'channel-sentinel',
  }
  await expect(ChannelAcpWorker.start({
    runtime,
    config,
    providerId: 'chosen',
    model: 'model',
    cwd: '/test/project',
    env,
    handlers: { update: () => {} },
  })).rejects.toThrow(/ACP_UNAVAILABLE|ADAPTER_UNAVAILABLE/u)
  const child = vi.mocked(checkTerminalClient).mock.calls[0]![1]!.env!
  expect(child).toMatchObject({
    PATH: '/test/bin',
    HOME: '/test/home',
    HTTPS_PROXY: 'http://proxy.test',
    NODE_USE_ENV_PROXY: '1',
  })
  expect(child.NODE_OPTIONS).toBeUndefined()
  expect(child.OTHER_PROVIDER_KEY).toBeUndefined()
  expect(child.CHANNEL_SECRET).toBeUndefined()
  expect(child.CHOSEN_KEY).toBeUndefined()
  if (runtime === 'agy') expect(child.AGY_LLM_GATEWAY_API_KEY).toBe('selected-sentinel')
  if (runtime === 'dsh') expect(child.CORDISX_DSH_SERVICE_KEY).toBe('selected-sentinel')
  if (runtime === 'claude-code') expect(JSON.stringify(child)).not.toContain('selected-sentinel')
})
