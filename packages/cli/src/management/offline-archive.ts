import { loadHomeConfig } from '../config/home-config.js'
import type { StagedPluginPackage } from '../launcher/plugin-package-types.js'
import type { PluginManagementRequest, PluginManagementResult, PluginManagementSnapshot } from './contracts.js'

export type ArchiveRequest = Extract<PluginManagementRequest, { kind: 'plugin-plan-archive' }>

/** Bound to one local invocation. Running management owners and RPC clients never receive this object. */
export interface OfflineArchiveSelection {
  readonly request: ArchiveRequest
  check(snapshot: PluginManagementSnapshot): Promise<'ready' | 'already-installed'>
  stage(): Promise<StagedPluginPackage>
}
export async function planArchive(
  selection: OfflineArchiveSelection | undefined,
  request: ArchiveRequest,
  snapshot: PluginManagementSnapshot,
): Promise<PluginManagementResult | undefined> {
  if (selection?.request !== request) {
    return {
      status: 'rejected',
      request,
      snapshot,
      error: { code: 'operation-unavailable', message: 'Local archives require the offline CLI.' },
    }
  }
  if (await selection.check(snapshot) === 'already-installed') {
    return {
      status: 'applied',
      request,
      snapshot,
      pendingActivation: snapshot.runtime.kind === 'inactive' && snapshot.runtime.pendingActivation,
      alreadyInstalled: true,
    }
  }
}
export async function stageArchiveForPlan(
  selection: OfflineArchiveSelection | undefined,
  request: ArchiveRequest,
  snapshot: PluginManagementSnapshot,
) {
  if (selection?.request !== request) throw new Error('Offline archive plan is unavailable.')
  await selection.check(snapshot)
  const staged = await selection.stage()
  if (staged.digest !== request.digest) throw new Error('Local archive changed after planning.')
  return staged
}

// Both inputs have already been validated as exact semantic versions by their package resolver.
function compareVersions(left: string, right: string): number {
  const parts = (value: string) => {
    const [version] = value.split('+', 1)
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/u.exec(version!)
    if (!match) throw new Error('Cannot compare the installed plugin version.')
    return { core: match.slice(1, 4).map(BigInt), pre: match[4]?.split('.') }
  }
  const candidate = parts(left)
  const installed = parts(right)
  for (const [index, part] of candidate.core.entries()) {
    if (part !== installed.core[index]) return part > installed.core[index]! ? 1 : -1
  }
  if (!candidate.pre || !installed.pre) return Number(!candidate.pre) - Number(!installed.pre)
  for (let index = 0; index < Math.min(candidate.pre.length, installed.pre.length); index++) {
    const candidatePart = candidate.pre[index]!
    const installedPart = installed.pre[index]!
    if (candidatePart === installedPart) continue
    const candidateNumeric = /^\d+$/u.test(candidatePart)
    const installedNumeric = /^\d+$/u.test(installedPart)
    if (candidateNumeric && installedNumeric) {
      if (BigInt(candidatePart) === BigInt(installedPart)) continue
      return BigInt(candidatePart) > BigInt(installedPart) ? 1 : -1
    }
    if (candidateNumeric !== installedNumeric) return candidateNumeric ? -1 : 1
    return candidatePart > installedPart ? 1 : -1
  }
  return candidate.pre.length - installed.pre.length
}

export async function checkArchiveSelection(
  request: ArchiveRequest,
  snapshot: PluginManagementSnapshot,
  configPath: string,
) {
  const config = await loadHomeConfig(configPath)
  if (!Object.hasOwn(config.apps[config.defaultApp]!.profiles, snapshot.profileId)) {
    throw new Error('Selected plugin profile does not exist.')
  }
  if (config.plugins.some(p => p.id === request.pluginId)) throw new Error('A launcher-configured plugin owns this id.')
  const existing = snapshot.plugins.find(p => p.id === request.pluginId)
  if (!existing) {
    if (request.action === 'update') throw new Error('Cannot update a plugin that is not installed.')
    return 'ready' as const
  }
  if (existing.canonicalSource !== request.canonicalSource) {
    throw new Error('Installed plugin canonical source differs.')
  }
  if (existing.digest === request.digest && existing.status !== 'failed') return 'already-installed' as const
  if (request.action !== 'update') {
    throw new Error('The plugin is already installed. Use plugin update for a newer archive.')
  }
  if (!existing.enabled) throw new Error('Cannot update a disabled local archive without changing its enabled state.')
  if (compareVersions(request.version, existing.version) <= 0) {
    throw new Error('Archive update requires a newer version.')
  }
  return 'ready' as const
}
