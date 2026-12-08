import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  ensureCordisXHomeDirectory,
  type HomeConfigPathOptions,
  loadHomeConfig,
  resolveHomeConfigPath,
} from '../config/home-config.js'
import { stageLocalPluginArchive } from '../launcher/configured-plugin-archive.js'
import { recordOfficialOwnerArchiveReceipt } from '../launcher/official-plugin-provenance.js'
import { removeStagedPluginPackage } from '../launcher/plugin-package.js'
import { acquireProfileRuntimeOwner } from '../launcher/profile-runtime-owner.js'
import { type ArchiveRequest, checkArchiveSelection } from '../management/offline-archive.js'
import { openPluginManagementService } from '../management/service.js'
import type { CordisXPluginManagementInvocation } from './management-parse.js'

/** CLI-only. Paths never enter a renderer, an owner RPC or a persisted plan. */
export async function openOfflineArchivePlan(
  invocation: CordisXPluginManagementInvocation,
  options: HomeConfigPathOptions,
) {
  const { archive, target: pluginId, version, command: action } = invocation
  const profileId = invocation.options.profile
  if (!archive || !pluginId || !version || !profileId || (action !== 'install' && action !== 'update')) {
    throw new Error('Invalid local archive selection.')
  }
  const configPath = resolveHomeConfigPath(options)
  const homeDir = path.dirname(configPath)
  const checkConfig = await loadHomeConfig(configPath)
  if (!Object.hasOwn(checkConfig.apps[checkConfig.defaultApp]!.profiles, profileId)) {
    throw new Error('Selected plugin profile does not exist.')
  }
  // Archive operations must not repair permissions or initialize a home as a side effect.
  await ensureCordisXHomeDirectory({ configPath })
  const release = await acquireProfileRuntimeOwner(homeDir, profileId)
  try {
    const identity = { pluginId, version, canonicalSource: archive.canonicalSource, integrity: archive.integrity }
    const temp = await mkdtemp(path.join(os.tmpdir(), 'cordisx-archive-plan-'))
    let digest: `sha256:${string}` | undefined
    try {
      digest = (await stageLocalPluginArchive(temp, archive.path, pluginId, identity)).digest
    } finally {
      if (digest) await removeStagedPluginPackage(temp, digest)
      await rm(temp, { recursive: true, force: true })
    }
    const request: ArchiveRequest = { kind: 'plugin-plan-archive', action, ...identity, digest }
    const service = await openPluginManagementService({
      configPath,
      homeDir,
      profileId,
      watch: false,
      offlineArchive: {
        request,
        check: snapshot => checkArchiveSelection(request, snapshot, configPath),
        stage: async () => {
          const staged = await stageLocalPluginArchive(homeDir, archive.path, pluginId, identity)
          await recordOfficialOwnerArchiveReceipt({
            homeDir,
            profileId,
            pluginId,
            canonicalSource: identity.canonicalSource,
            version: identity.version,
            digest: staged.digest,
            integrity: staged.artifactIntegrity,
          })
          return staged
        },
      },
    })
    return { request, service }
  } finally {
    await release()
  }
}
