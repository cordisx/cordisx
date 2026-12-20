import { mkdir, mkdtemp } from 'node:fs/promises'
import path from 'node:path'
import { loadConfig, resolveCordisXProjectConfig } from '../launcher/config.js'
import { WebDevelopmentGeneration } from '../launcher/web-development-generation.js'
import type { PluginGenerationArtifactServer } from '../launcher/plugin-generation-artifact-server.js'
import { diagnostic, diagnosticError } from '../diagnostics/context.js'
import type { ManagerWebDevelopmentSource } from './manager-web-development.js'
import { markEsbuildActive } from './service-owner-watchdog.js'

export function ownerWebDevelopmentSource(
  owner: WebDevelopmentGeneration | undefined,
): ManagerWebDevelopmentSource | undefined {
  if (!owner) return undefined
  return {
    currentRevision: () => owner.currentRevision(),
    subscribe: listener => owner.subscribe(candidate => listener(candidate.revision)),
  }
}

export async function prepareOwnerWebDevelopment(input: {
  readonly environment: NodeJS.ProcessEnv
  readonly homeDir: string
  readonly profileId: string
  readonly generation: string
  readonly server: () => Promise<PluginGenerationArtifactServer>
  readonly current: () => boolean
}) {
  const prepared = await prepareServiceWebDevelopment({
    ...input,
    configPath: input.environment.CORDISX_WEB_DEVELOPMENT_CONFIG,
    deployment: input.environment.CORDISX_WEB_DEPLOYMENT,
    onSourceChanged: () => diagnostic({ event: 'web-development-source-changed' }),
  })
  prepared?.owner.startAutoRebuild({
    onPublished: candidate =>
      diagnostic({
        event: 'web-development-rebuilt',
        generation: candidate.generation,
        revision: candidate.revision,
      }),
    onError: error => diagnostic({ event: 'web-development-rebuild-failed', ...diagnosticError(error) }),
  })
  return prepared
}

/** Only the local Launcher may supply this explicit source composition. */
export async function prepareServiceWebDevelopment(input: {
  readonly configPath: string | undefined
  readonly homeDir: string
  readonly profileId: string
  readonly generation: string
  readonly deployment: string | undefined
  readonly server: () => Promise<PluginGenerationArtifactServer>
  readonly current: () => boolean
  readonly onSourceChanged: () => void
}) {
  if (input.configPath === undefined) return undefined
  if (!path.isAbsolute(input.configPath) || input.deployment !== undefined) {
    throw new Error('Web source development requires a local-only launcher configuration')
  }
  const location = resolveCordisXProjectConfig(input.configPath, process.cwd())
  const config = await loadConfig(location.configPath, {
    projectRoot: location.projectRoot,
    profileId: input.profileId,
  })
  const selected = config.plugins.filter(plugin => plugin.enabled)
  if (selected.length !== 1 || !selected[0] || selected[0].developmentIdentityEntry !== undefined) {
    throw new Error('Web source development requires one direct local plugin entry')
  }
  const graphParent = path.join(input.homeDir, 'cache', 'web-development')
  await mkdir(graphParent, { recursive: true, mode: 0o700 })
  const graphRoot = await mkdtemp(path.join(graphParent, 'generation-'))
  const owner = new WebDevelopmentGeneration({
    pluginId: selected[0].id,
    entry: selected[0].entry,
    profileId: input.profileId,
    ownerGeneration: input.generation,
    graphRoot,
    server: await input.server(),
    isOwnerCurrent: input.current,
    onSourceChanged: input.onSourceChanged,
  })
  try {
    markEsbuildActive()
    const candidate = await owner.prepare()
    owner.publish(candidate)
    return { owner, candidate }
  } catch (error) {
    owner.close()
    throw error
  }
}
