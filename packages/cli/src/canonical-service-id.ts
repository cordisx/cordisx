import { parseMeshProviderId } from './mesh/protocol-v1.js'

const ACP_WRAPPER_PREFIXES = ['acp-agy-', 'acp-dsh-', 'acp-claude-code-'] as const

function stripAcpWrapper(raw: string): string {
  for (const prefix of ACP_WRAPPER_PREFIXES) {
    if (raw.startsWith(prefix) && raw.length > prefix.length) {
      return raw.slice(prefix.length)
    }
  }
  return raw
}

function normalizeCanonicalToken(raw: string): string {
  const stripped = stripAcpWrapper(raw.trim())
  switch (stripped) {
    case 'agy-local':
    case 'native:agy':
    case 'antigravity':
    case 'agy':
      return 'agy'
    case 'claude-code-local':
    case 'native:claude-code':
    case 'claude':
    case 'claude-code':
      return 'claude-code'
    case 'acp-aiden':
    case 'aiden-local':
    case 'aiden':
      return 'aiden'
    case 'codex':
    case 'openai':
      return 'openai'
    default:
      return stripped
  }
}

/**
 * Resolve the cross-device, cross-runtime logical model service ID from a raw
 * `providerId` and/or `serviceId` (e.g. `mesh:node_x:acp-agy-agent-plan` → `agent-plan`,
 * `acp-dsh-fm-aiden` → `fm-aiden`, `agy-local` → `agy`).
 */
export function resolveCanonicalServiceId(input: {
  readonly providerId?: string | undefined
  readonly serviceId?: string | undefined
}): string | undefined {
  const rawProvider = typeof input.providerId === 'string' ? input.providerId.trim() : ''
  const rawService = typeof input.serviceId === 'string' ? input.serviceId.trim() : ''

  if (rawProvider) {
    const mesh = parseMeshProviderId(rawProvider)
    if (mesh) {
      const remote = mesh.remoteProviderId.trim()
      if (remote) return normalizeCanonicalToken(remote)
    }
  }

  if (rawService) {
    const meshService = parseMeshProviderId(rawService)
    if (meshService && meshService.remoteProviderId.trim()) {
      return normalizeCanonicalToken(meshService.remoteProviderId)
    }
    return normalizeCanonicalToken(rawService)
  }

  if (rawProvider) {
    return normalizeCanonicalToken(rawProvider)
  }

  return undefined
}

/**
 * Resolve the owning node ID for a provider ID (`mesh:<nodeId>:<remote>` → `<nodeId>`,
 * everything else → `'local'`).
 */
export function resolveTargetNodeId(providerId: string | undefined): string {
  if (typeof providerId !== 'string') return 'local'
  return parseMeshProviderId(providerId)?.nodeId ?? 'local'
}
