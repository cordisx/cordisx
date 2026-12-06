import type { ManagedServiceNodeActivation } from './managed-service-node-host.js'
import type { ManagedServiceNativeActivation } from './managed-service-plugin-lifecycle.js'
import type { NativeSubmissionCdpAuthority } from './native-submission-cdp-channel.js'
import type { NativeResourceTransform } from './native-predispatch-interception.js'
import type { NativeAccountCapabilityDescriptor } from '../native-account-capability.js'
import type { ChatExecutionPreferences } from './chat-execution-preferences.js'
import type { TerminalProviderRequest, TerminalProviderResult } from './terminal-provider.js'
import type { CliModelExportResult } from './model-catalog/cli-export.js'
import type { ModelExportRequest } from '../cli/model-export-parse.js'
import type { ExistingTerminalProviderSource } from './existing-terminal-provider-rpc.js'
import type { NativeSubmissionCatalogOptions } from './native-submission-options.js'

export type NativeSubmissionActivation =
  & Pick<ManagedServiceNodeActivation, 'nativeProviderIds' | 'prepareNativeConnection'>
  & {
    readonly startup?: ManagedServiceNativeActivation['startup']
    readonly startupObserver?: ManagedServiceNativeActivation['startupObserver']
    subscribeNativeProviders?(listener: () => void): () => void
  }

export interface NativeSubmissionInstallation {
  readonly authority: NativeSubmissionCdpAuthority
  readonly adapterLifecycle?: {
    lifecycle(target: string, status: 'active' | 'unavailable'): Promise<void>
    close(): Promise<void>
  }
  readonly transforms: readonly NativeResourceTransform[]
  readonly accountCapability?: NativeAccountCapabilityDescriptor
}
export interface NativeSubmissionComposition {
  readonly codex?: (operation: string, input: unknown, metadata?: unknown) => Promise<unknown>
  readonly chatExecution?: ChatExecutionPreferences
  readonly channelSession?: import('./channel-native-sessions.js').ChannelNativeSessions
  readonly terminalProvider?: (request: TerminalProviderRequest) => Promise<TerminalProviderResult>
  readonly modelExport?: (request: ModelExportRequest) => Promise<CliModelExportResult>
  readonly installation: NativeSubmissionInstallation
  readonly environment: Readonly<Record<string, string>>
  readonly suspendRemoteProvider?: () => void
  readonly reconnectRemoteProvider?: (
    owner: NonNullable<ExistingTerminalProviderSource['expectedOwner']>,
  ) => Promise<void>
  close(): Promise<void>
}
export interface NativeSubmissionBootstrap {
  readonly modelSelectionCompatibility: Promise<'unsupported' | undefined>
  readonly environment: Readonly<Record<string, string>>
  bindLogicalFenceOwner(owner: import('./profile-logical-conversation-owner.js').ProfileLogicalConversationOwner): void
  complete(
    activation: NativeSubmissionActivation,
    codexHome: string,
    options?: NativeSubmissionCatalogOptions,
  ): Promise<NativeSubmissionComposition>
  close(): Promise<void>
}
