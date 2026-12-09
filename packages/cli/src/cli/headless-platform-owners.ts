import os from 'node:os'
import path from 'node:path'
import type { createServiceCodexPlatform } from './service-codex-platform.js'
import { LocalMultiRuntimeHistoryCatalog } from '../local-history/index.js'
import { localPlatformRuntime } from '../providers/local-acp-provider.js'
import { ServiceApprovalRegistry } from '../launcher/service-approval-registry.js'
import { SessionRealtimeHub } from '../launcher/session-realtime-hub.js'
import { RuntimeApprovalJournal } from './runtime-approval-journal.js'
import { ServiceContinuationSourceOwner } from './service-continuation-source-owner.js'
import { headlessWebContinuation } from './headless-web-continuation.js'

/** Share the same native write owner and approval ledger across both profile startup configurations. */
export function headlessPlatformOwners(input: {
  homeDir: string
  appId: string
  profileId: string
  configPath: string
  generation: string
  environment: NodeJS.ProcessEnv
  userHome?: string
  codexHome?: string
  managedRuntime?: Parameters<typeof createServiceCodexPlatform>[0]['managedRuntime']
}) {
  const stateDirectory = path.join(input.homeDir, 'apps', input.appId, 'profiles', input.profileId, 'platform-runtime')
  const owner = new ServiceContinuationSourceOwner(stateDirectory)
  const approvals = new ServiceApprovalRegistry(
    new RuntimeApprovalJournal({ homeDir: input.homeDir, profileId: input.profileId }),
  )
  const realtimeHub = new SessionRealtimeHub()
  const resolvedUserHome = input.userHome || input.environment.HOME || input.environment.USERPROFILE || os.homedir()
  const resolvedCodexHome = input.codexHome || input.environment.CODEX_HOME || path.join(resolvedUserHome, '.codex')
  const isDefaultUserCodexHome = path.resolve(resolvedCodexHome) === path.resolve(resolvedUserHome, '.codex')
  const localHistory = input.environment.CORDISX_DISABLE_HOST_RUNTIME_DISCOVERY === '1'
    ? undefined
    : new LocalMultiRuntimeHistoryCatalog({
      cacheDirectory: stateDirectory,
      codexHome: resolvedCodexHome,
      ...(input.environment.ANTIGRAVITY_APP_DATA_DIR
        ? { antigravityHome: input.environment.ANTIGRAVITY_APP_DATA_DIR }
        : isDefaultUserCodexHome
        ? { antigravityHome: path.join(resolvedUserHome, '.gemini', 'antigravity') }
        : {}),
      ...(input.environment.CLAUDE_CONFIG_DIR
        ? { claudeHome: input.environment.CLAUDE_CONFIG_DIR }
        : isDefaultUserCodexHome
        ? { claudeHome: path.join(resolvedUserHome, '.claude') }
        : {}),
      ...(input.environment.AIDEN_HOME
        ? { aidenHome: input.environment.AIDEN_HOME }
        : isDefaultUserCodexHome
        ? { aidenHome: path.join(resolvedUserHome, '.aiden') }
        : {}),
    })
  return {
    approvals,
    realtimeHub,
    forwardNotification(
      primary?: (method: string, params: unknown) => void,
      secondary?: (method: string, params: unknown) => void,
    ) {
      return (method: string, params: unknown) => {
        primary?.(method, params)
        secondary?.(method, params)
        realtimeHub.ingestCodexNotification(method, params)
      }
    },
    localHistory,
    sourceFence: owner.nativeRequest,
    options(
      source: Parameters<typeof headlessWebContinuation>[0]['source'],
      channel?: Parameters<typeof headlessWebContinuation>[0]['channel'],
    ) {
      return {
        stateDirectory,
        continuationOwner: owner,
        generation: input.generation,
        localRuntime: localPlatformRuntime(input.profileId, input.configPath, input.homeDir),
        localRuntimeEnvironment: input.environment,
        localRuntimeConfigPath: input.configPath,
        ...(input.environment.CORDISX_DISABLE_HOST_RUNTIME_DISCOVERY === '1'
          ? {}
          : { nativeExternalRuntimes: true as const }),
        ...(localHistory ? { localHistory } : {}),
        ...(input.managedRuntime ? { managedRuntime: input.managedRuntime } : {}),
        approvalRegistry: approvals,
        realtimeHub,
        webContinuation: headlessWebContinuation({
          owner,
          stateDirectory,
          configPath: input.configPath,
          env: input.environment,
          source,
          ...(channel ? { channel } : {}),
        }),
      }
    },
    async close() {
      try {
        localHistory?.close()
        realtimeHub.close()
        approvals.close()
      } finally {
        await owner.close()
      }
    },
  }
}
