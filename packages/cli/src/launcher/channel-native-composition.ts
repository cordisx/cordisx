import path from 'node:path'
import type { AgentBridge } from './agent-bridge.js'
import type { NativeSubmissionCatalogOptions } from './native-submission-composition.js'
import type { startNativeSubmissionControlServer } from './native-submission-control-server.js'
import type { ChatExecutionPreferences } from './chat-execution-preferences.js'
import { ChannelNativeSessions } from './channel-native-sessions.js'
import { configuredChannelCliContext } from './channel-cli-context.js'
import { acquireChannelLogicalNativeLease } from './channel-logical-native-lease.js'
import { loadHomeConfig } from '../config/home-config.js'
import { channelExternalRuntimeHome } from './channel-external-runtime-home.js'

/** Compose the Channel native seam from the same authority as ordinary model tools. */
export function createChannelNativeSession(input: {
  options: NativeSubmissionCatalogOptions
  codexHome: string
  nativeVersion?: string
  selection: (
    threadId: string,
  ) => Promise<import('./native-source-configuration.js').NativeSourceConfiguration | undefined>
  bridge: () => AgentBridge | undefined
  control: Awaited<ReturnType<typeof startNativeSubmissionControlServer>>
  execution: ChatExecutionPreferences | undefined
  configuration?: import('./codex-chat-configuration.js').CodexChatConfiguration | undefined
  models: (
    operation: string,
    value: unknown,
    metadata?: unknown,
    beforeEffect?: () => Promise<boolean>,
  ) => Promise<unknown>
  memoryConnect?: import('./channel-user-memory-model.js').ChannelMemoryModelConnection | undefined
  managedProvider?: ((id: string) => boolean) | undefined
}) {
  const { options, bridge, control, execution, models } = input
  const runtimeHome = options.managedCatalog
    ? channelExternalRuntimeHome(options.managedCatalog.homeDir, options.managedCatalog.profileId)
    : undefined
  return new ChannelNativeSessions({
    bridge,
    memoryConnect: input.memoryConnect,
    models: (operation, value, beforeEffect) => models(operation, value, undefined, beforeEffect),
    sourceConfiguration: input.selection,
    nativeRequest: (method, params) => control.nativeRequest(method, params),
    logicalOwnerIdentity: () => control.nativeOwnerIdentity(),
    logicalHandoffWriteGuardReady: () => control.logicalHandoffReady(),
    ...(options.logicalOwner
      ? { logicalMigrationLease: (source: string) => acquireChannelLogicalNativeLease(control, source) }
      : {}),
    ...(input.nativeVersion ? { nativeVersion: input.nativeVersion } : {}),
    ...(execution ? { execution } : {}),
    ...(input.configuration ? { configuration: input.configuration } : {}),
    ...(options.contextObserver ? { contextObserver: options.contextObserver } : {}),
    ...(options.channelName ? { name: options.channelName } : {}),
    ...(options.channelSectionName ? { sectionName: options.channelSectionName } : {}),
    subscribeApprovals: listener => control.subscribeNativeApprovals(listener),
    subscribeContinuationEvents: listener => control.subscribeContinuationEvents(listener),
    respondApproval: value => control.respondNativeApproval(value),
    codexHome: input.codexHome,
    cwd: options.managedCatalog?.homeDir ?? path.dirname(input.codexHome),
    ...(options.managedCatalog
      ? {
        external: {
          config: () => loadHomeConfig(path.join(options.managedCatalog!.homeDir, 'config.json')),
          env: {
            ...process.env,
            ...options.nativeDiscoveryEnvironment,
            CORDISX_HOME: options.managedCatalog.homeDir,
            DSH_HOME: runtimeHome!.dshHome,
            CLAUDE_CONFIG_DIR: runtimeHome!.claudeHome,
          },
          agyAppDataDir: runtimeHome!.agyAppDataDir,
          ...(input.managedProvider ? { managed: input.managedProvider } : {}),
          ...(input.memoryConnect ? { connect: input.memoryConnect } : {}),
          ...(options.channel ? { channel: options.channel } : {}),
          ...(options.channel ? { sessionTools: models } : {}),
        },
      }
      : {}),
    ...(options.managedCatalog
      ? { cli: configuredChannelCliContext(options.managedCatalog.homeDir, options.managedCatalog.profileId) }
      : {}),
    ...(options.defaultProviderId ? { providerId: options.defaultProviderId } : {}),
    ...(options.defaultModelId ? { model: options.defaultModelId } : {}),
  })
}
