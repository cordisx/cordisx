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
    : surface === 'agy-acp'
    ? ['google-generative-ai']
    : ['openai-responses', 'anthropic-messages', 'openai-completions', 'google-generative-ai']
  const candidates = service.protocols.filter(protocol => supported.includes(protocol))
  const configured = service.runtimeProtocols?.[surface === 'dsh' ? 'dsh' : 'agy']
  if (configured !== undefined) {
    if (!candidates.includes(configured)) throw new Error('Selected runtime protocol is unavailable for this surface')
    return configured
  }
  if (candidates.length === 1) return candidates[0]!
  if (surface === 'dsh' && candidates.length > 1) {
    const legacy = [
      ...(service.models?.codex?.includes(model) && candidates.includes('openai-responses')
        ? ['openai-responses' as const]
        : []),
      ...(service.models?.claude?.includes(model) && candidates.includes('anthropic-messages')
        ? ['anthropic-messages' as const]
        : []),
    ]
    if (legacy.length === 1) return legacy[0]!
  }
  if (candidates.length === 0) throw new Error('Model service has no supported protocol for this runtime')
  throw new Error('Select a protocol for this runtime in the model service configuration')
}
