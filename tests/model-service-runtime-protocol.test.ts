import { describe, expect, it } from 'vitest'
import type { HomeConfigModelServiceProvider } from '../packages/cli/src/config/home-config.js'
import { selectRuntimeServiceProtocol } from '../packages/cli/src/launcher/model-service-runtime-protocol.js'

const service: HomeConfigModelServiceProvider = {
  id: 'fixture',
  kind: 'model-service',
  displayName: 'Fixture',
  baseUrl: 'https://example.test',
  apiKeyEnv: 'FIXTURE_KEY',
  protocols: ['openai-responses', 'anthropic-messages', 'openai-completions', 'google-generative-ai'],
  models: { codex: ['codex-model'], claude: ['claude-model'], shared: ['shared-model'] },
}

describe('runtime-specific model service protocols', () => {
  it('uses an explicit protocol for agy-cli and agy-acp while refusing unsupported CLI protocols', () => {
    const selected = { ...service, runtimeProtocols: { agy: 'openai-completions' as const } }
    expect(selectRuntimeServiceProtocol(selected, 'agy-cli', 'shared-model')).toBe('openai-completions')
    expect(selectRuntimeServiceProtocol(selected, 'agy-acp', 'shared-model')).toBe('openai-completions')
    const responsesOnly = { ...service, runtimeProtocols: { agy: 'openai-responses' as const } }
    expect(() => selectRuntimeServiceProtocol(responsesOnly, 'agy-cli', 'shared-model'))
      .toThrow('unavailable for this surface')
    expect(selectRuntimeServiceProtocol(responsesOnly, 'agy-acp', 'shared-model')).toBe('openai-responses')
  })

  it('selects all relay-supported protocols deterministically for agy-acp', () => {
    expect(selectRuntimeServiceProtocol(service, 'agy-acp', 'shared-model')).toBe('google-generative-ai')
    const nonGemini = {
      ...service,
      protocols: ['openai-responses', 'anthropic-messages'] as const,
      runtimeProtocols: { dsh: 'openai-responses' as const },
    }
    expect(selectRuntimeServiceProtocol(nonGemini, 'agy-acp', 'shared-model')).toBe('openai-responses')
    const dualNoRuntime = {
      ...service,
      protocols: ['openai-completions', 'anthropic-messages'] as const,
    }
    expect(selectRuntimeServiceProtocol(dualNoRuntime, 'agy-acp', 'shared-model')).toBe('openai-completions')
  })

  it('reuses unambiguous legacy model catalogs for DeepSeek Harness', () => {
    expect(selectRuntimeServiceProtocol(service, 'dsh', 'codex-model')).toBe('openai-responses')
    expect(selectRuntimeServiceProtocol(service, 'dsh', 'claude-model')).toBe('anthropic-messages')
  })

  it('refuses to guess when multiple protocols are compatible on agy-cli and dsh', () => {
    expect(() => selectRuntimeServiceProtocol(service, 'agy-cli', 'shared-model')).toThrow('Select a protocol')
    expect(() => selectRuntimeServiceProtocol(service, 'dsh', 'shared-model')).toThrow('Select a protocol')
  })
})
