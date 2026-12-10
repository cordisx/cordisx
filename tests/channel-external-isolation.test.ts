import { expect, it } from 'vitest'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { sharedTerminalServices } from '../packages/cli/src/cli/terminal-shared-service.js'
import { channelAcpEnvironment } from '../packages/cli/src/launcher/channel-acp-environment.js'
import { channelExternalServices } from '../packages/cli/src/launcher/channel-external-catalog.js'
import { channelExternalRuntimeHome } from '../packages/cli/src/launcher/channel-external-runtime-home.js'

it.each(['claude-code', 'agy', 'dsh'] as const)(
  'limits %s worker environment to transport and selected service settings',
  runtime => {
    const result = channelAcpEnvironment(
      {
        PATH: '/test/bin',
        HOME: '/test/home',
        HTTPS_PROXY: 'http://proxy.test',
        CHANNEL_SECRET: 'channel-sentinel',
        OTHER_PROVIDER_KEY: 'other-sentinel',
        SELECTED_KEY: 'selected-sentinel',
        AGY_LLM_GATEWAY_API_KEY: 'selected-sentinel',
        CORDISX_DSH_SERVICE_KEY: 'selected-sentinel',
      },
      runtime,
      'SELECTED_KEY',
    )
    expect(result).toMatchObject({ PATH: '/test/bin', HOME: '/test/home', HTTPS_PROXY: 'http://proxy.test' })
    expect(result.CHANNEL_SECRET).toBeUndefined()
    expect(result.OTHER_PROVIDER_KEY).toBeUndefined()
    expect(result.SELECTED_KEY).toBeUndefined()
    expect(result.AGY_LLM_GATEWAY_API_KEY).toBe(runtime === 'agy' ? 'selected-sentinel' : undefined)
    expect(result.CORDISX_DSH_SERVICE_KEY).toBe(runtime === 'dsh' ? 'selected-sentinel' : undefined)
    expect(() => channelAcpEnvironment({}, runtime, 'PATH')).toThrow('MODEL_SERVICE_KEY_ENV_INVALID')
  },
)

it('exposes all relay-supported protocols to the AGY ACP catalog while keeping the CLI catalog direct-only', () => {
  const service = (
    id: string,
    protocols: ('openai-completions' | 'openai-responses' | 'anthropic-messages' | 'google-generative-ai')[],
    selected?: 'openai-completions' | 'openai-responses' | 'anthropic-messages' | 'google-generative-ai',
  ) => ({
    id,
    kind: 'model-service' as const,
    displayName: id,
    baseUrl: 'https://example.test',
    apiKeyEnv: 'KEY',
    protocols,
    models: { agy: ['model'] },
    ...(selected ? { runtimeProtocols: { agy: selected } } : {}),
  })
  const config = {
    ...createDefaultHomeConfig(),
    providers: [
      service('completions', ['openai-completions']),
      service('responses', ['openai-responses']),
      service('anthropic', ['anthropic-messages']),
      service('both-openai', ['openai-completions', 'google-generative-ai'], 'openai-completions'),
      service('both-gemini', ['openai-completions', 'google-generative-ai'], 'google-generative-ai'),
      service('gemini', ['google-generative-ai']),
    ],
  }
  expect(sharedTerminalServices(config, 'agy').map(row => row.providerId))
    .toEqual(['completions', 'both-openai', 'both-gemini', 'gemini'])
  expect(channelExternalServices(config, 'agy').map(row => row.providerId))
    .toEqual(['completions', 'responses', 'anthropic', 'both-openai', 'both-gemini', 'gemini'])
})

it('assigns stable but distinct DSH and AGY state locations to each CordisX profile', () => {
  const first = channelExternalRuntimeHome('/test/cordisx', 'one')
  expect(channelExternalRuntimeHome('/test/cordisx', 'one')).toEqual(first)
  expect(channelExternalRuntimeHome('/test/cordisx', 'two').dshHome).not.toBe(first.dshHome)
  expect(channelExternalRuntimeHome('/test/cordisx', 'two').claudeHome).not.toBe(first.claudeHome)
  expect(channelExternalRuntimeHome('/test/cordisx', 'two').agyAppDataDir).not.toBe(first.agyAppDataDir)
  expect(channelExternalRuntimeHome('/test/other', 'one').agyAppDataDir).not.toBe(first.agyAppDataDir)
  expect(() => channelExternalRuntimeHome('/test/cordisx', '../other')).toThrow('CHANNEL_RUNTIME_HOME_INVALID')
})
