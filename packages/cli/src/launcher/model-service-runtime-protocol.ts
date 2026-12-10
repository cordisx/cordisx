import type { HomeConfigModelServiceProvider, HomeConfigProviderProtocol } from '../config/home-config.js'

export type ExternalRuntimeSurface = 'agy-cli' | 'agy-acp' | 'dsh'

/** Select only a declared protocol that the particular runtime surface supports. */
export function selectRuntimeServiceProtocol(
  service: HomeConfigModelServiceProvider,
  surface: ExternalRuntimeSurface,
  model: string,
): HomeConfigProviderProtocol {
  const supported: readonly HomeConfigProviderProtocol[] = surface === 'agy-cli'
    ? ['google-generative-ai', 'openai-completions']
    : ['google-generative-ai', 'openai-responses', 'openai-completions', 'anthropic-messages']
  const candidates = service.protocols.filter(protocol => supported.includes(protocol))
  const configured = service.runtimeProtocols?.[surface === 'dsh' ? 'dsh' : 'agy']
  if (configured !== undefined) {
    if (!candidates.includes(configured)) throw new Error('Selected runtime protocol is unavailable for this surface')
    return configured
  }
  if (candidates.length === 1) return candidates[0]!
  if ((surface === 'dsh' || surface === 'agy-acp') && candidates.length > 1) {
    if (surface === 'agy-acp') {
      if (candidates.includes('google-generative-ai')) return 'google-generative-ai'
      const dshConfigured = service.runtimeProtocols?.dsh
      if (dshConfigured !== undefined && candidates.includes(dshConfigured)) return dshConfigured
    }
    const legacy = [
      ...(service.models?.codex?.includes(model) && candidates.includes('openai-responses')
        ? ['openai-responses' as const]
        : []),
      ...(service.models?.claude?.includes(model) && candidates.includes('anthropic-messages')
        ? ['anthropic-messages' as const]
        : []),
    ]
    if (legacy.length === 1) return legacy[0]!
    if (surface === 'agy-acp') {
      for (const preferred of ['openai-completions', 'openai-responses', 'anthropic-messages'] as const) {
        if (candidates.includes(preferred)) return preferred
      }
    }
  }
  if (candidates.length === 0) throw new Error('Model service has no supported protocol for this runtime')
  throw new Error('Select a protocol for this runtime in the model service configuration')
}
