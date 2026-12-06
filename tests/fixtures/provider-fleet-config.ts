import path from 'node:path'
import type { LocalCodexProviderConfig } from '../../packages/cli/src/providers/contracts.js'

export function fleetProviderConfig(root: string, id: string): LocalCodexProviderConfig {
  return {
    id,
    kind: 'local-codex',
    sourceProviderId: id,
    displayName: id.toUpperCase(),
    codexExecutable: 'codex',
    codexHome: path.join(root, id),
    enabled: true,
    timeoutMs: 1_000,
  }
}
