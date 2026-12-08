import path from 'node:path'
import type { createServiceCodexPlatform } from './service-codex-platform.js'
import { localPlatformRuntime } from '../providers/local-acp-provider.js'
import { ServiceApprovalRegistry } from '../launcher/service-approval-registry.js'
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
  managedRuntime?: Parameters<typeof createServiceCodexPlatform>[0]['managedRuntime']
}) {
  const stateDirectory = path.join(input.homeDir, 'apps', input.appId, 'profiles', input.profileId, 'platform-runtime')
  const owner = new ServiceContinuationSourceOwner(stateDirectory)
  const approvals = new ServiceApprovalRegistry(
    new RuntimeApprovalJournal({ homeDir: input.homeDir, profileId: input.profileId }),
  )
  return {
    approvals,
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
        ...(input.managedRuntime ? { managedRuntime: input.managedRuntime } : {}),
        approvalRegistry: approvals,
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
        approvals.close()
      } finally {
        await owner.close()
      }
    },
  }
}
