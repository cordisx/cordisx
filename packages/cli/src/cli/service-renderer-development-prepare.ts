import type { CordisXConfigPlugin } from '../launcher/config.js'
import type { WebDevelopmentCandidate, WebDevelopmentGeneration } from '../launcher/web-development-generation.js'
import type { CordisXPluginActivationItemV1 } from '../plugin-lifecycle-contracts.js'
import { loadServiceConfiguredArchive, loadServiceRendererInitialPackage } from './service-renderer-projection.js'
import { ServiceRendererDevelopmentPlugin } from './service-renderer-development-plugin.js'
import type { ServiceRendererSnapshot } from './service-renderer-bootstrap-state.js'

export function resolveServiceDevelopmentCandidate(
  development:
    | { readonly owner: WebDevelopmentGeneration; readonly candidate?: WebDevelopmentCandidate }
    | undefined,
): { readonly owner: WebDevelopmentGeneration; readonly candidate: WebDevelopmentCandidate } | undefined {
  if (!development) return undefined
  const candidate = development.owner.currentCandidate() ?? development.candidate
  return candidate ? { owner: development.owner, candidate } : undefined
}

export function selectServiceDevelopment(
  snapshot: ServiceRendererSnapshot,
  configured: readonly CordisXConfigPlugin[],
  development: { readonly candidate: WebDevelopmentCandidate } | undefined,
) {
  const id = development?.candidate.build.id
  return {
    original: id ? snapshot.active.plugins.find(plugin => plugin.id === id) : undefined,
    configured: configured.filter(plugin => plugin.id !== 'channel' && plugin.id !== id),
  }
}

export function selectedRendererPluginIds(
  configured: readonly { readonly plugin: { readonly id: string } }[],
  unavailable: readonly { readonly id: string }[],
  developmentId: string | undefined,
): Set<string> {
  return new Set([
    ...configured.map(item => item.plugin.id),
    ...unavailable.map(plugin => plugin.id),
    ...(developmentId ? [developmentId] : []),
  ])
}

/** Match one explicit Launcher source to the existing owner-selected plugin and data identity. */
export async function prepareServiceRendererDevelopment(input: {
  readonly homeDir: string
  readonly development: { readonly owner: WebDevelopmentGeneration; readonly candidate: WebDevelopmentCandidate }
  readonly configured: readonly CordisXConfigPlugin[]
  readonly installed: readonly CordisXConfigPlugin[]
  readonly original?: CordisXPluginActivationItemV1
  readonly current: () => boolean
}) {
  const { development, original } = input
  const selected = input.configured.filter(plugin => plugin.id === development.candidate.build.id)
  const installedPlugin = original === undefined ? undefined : input.installed.find(plugin => plugin.id === original.id)
  const config = (selected[0] ?? installedPlugin)?.config
  if (
    selected.length + Number(installedPlugin !== undefined) !== 1 || development.candidate.build.id === 'channel'
    || original && (!original.enabled || original.dependencies.length !== 0)
    || !config || typeof config !== 'object' || Array.isArray(config) || Object.keys(config).length !== 0
    || !development.owner.isCurrent(development.candidate)
  ) throw new Error('renderer-development-plugin-unavailable')
  const previous = original
    ? await loadServiceRendererInitialPackage(input.homeDir, original)
    : await loadServiceConfiguredArchive(input.homeDir, selected[0]!)
  if (!input.current() || previous.manifest.id !== development.candidate.build.id) {
    throw new Error('renderer-development-plugin-unavailable')
  }
  const lease = await development.owner.leaseFor(development.candidate)
  try {
    if (!input.current()) throw new Error('renderer-development-plugin-unavailable')
    const plugin = new ServiceRendererDevelopmentPlugin({
      homeDir: input.homeDir,
      owner: development.owner,
      candidate: development.candidate,
      lease,
      dataSource: previous.identitySource,
      ...(original === undefined ? {} : { installed: original }),
      config,
      current: input.current,
    })
    return { plugin, lease, dataSource: previous.identitySource }
  } catch (error) {
    development.owner.releaseRendererLease(development.candidate, lease)
    throw error
  }
}

/** Keep every installed record unchanged except the exact owner-approved source overlay. */
export function projectServiceDevelopmentOverlay(
  snapshot: ServiceRendererSnapshot,
  original: CordisXPluginActivationItemV1 | undefined,
  plugin: CordisXConfigPlugin | undefined,
) {
  if (!original || !plugin?.package) return { snapshot }
  const renderer = {
    ...original,
    version: plugin.package.version,
    digest: plugin.package.digest,
    moduleGeneration: plugin.package.moduleGeneration,
    ...(original.canonicalSource === undefined ? {} : { canonicalSource: plugin.source! }),
  }
  return {
    snapshot: {
      ...snapshot,
      active: {
        ...snapshot.active,
        plugins: snapshot.active.plugins.map(item => item.id === original.id ? renderer : item),
      },
    },
    override: { owner: original, renderer },
  }
}
