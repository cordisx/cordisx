import type {
  NativeSubmissionController,
  NativeSubmissionRuntimeAuthority,
  NativeSubmissionScope,
  NativeSubmissionSelectionAuthority,
} from './native-submission-controller.js'
import type { NativeQueueCdpAuthority } from './native-queue-cdp.js'
import type { NativeProviderSelection } from '../renderer/native-provider-submission-policy.js'
import type { CdpSession, CdpTarget } from './cdp-session.js'
import type { readNativeSourceConfiguration } from './native-source-configuration.js'
import type { NativeTaskCreationStatus } from './native-task-creation-readiness.js'
import type { ModelProviderDisplay } from '../model-provider-display.js'

export interface NativeSubmissionCdpAuthority {
  readonly selection: NativeSubmissionSelectionAuthority
  readonly runtime: NativeSubmissionRuntimeAuthority
  readonly agentSelection: {
    reserve(threadId: string): Promise<boolean>
    commit(input: Readonly<{ threadId: string; providerId: string; model: string }>): void
    release(threadId: string): void
  }
  bindController(controller: NativeSubmissionController): void
  bindQueueAuthority(authority: NativeQueueCdpAuthority): void
  queueReplayAllowed(threadId: string, selection: NativeProviderSelection): boolean
  sourceConfiguration(threadId: string): ReturnType<typeof readNativeSourceConfiguration>
  desktopIdentity(scope: NativeSubmissionScope): Promise<string | undefined>
  desktopOwnerIdentity(scope: NativeSubmissionScope): Promise<string | undefined>
  taskCreationAvailable(): Promise<boolean>
  taskCreationStatus(): Promise<NativeTaskCreationStatus>
  providerDisplays(): Promise<readonly ModelProviderDisplay[]>
  install(session: CdpSession, target: CdpTarget): Promise<{ dispose(session?: CdpSession): Promise<void> }>
}
