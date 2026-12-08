import type { NativeAccountCapabilityDescriptor } from '../native-account-capability.js'
import type { NativeResourceTransform } from './native-predispatch-interception.js'
import type { NativeSubmissionCdpAuthority } from './native-submission-cdp-channel.js'

/** Renderer installation and the lifecycle bound to this native Host generation. */
export interface NativeSubmissionInstallation {
  readonly authority: NativeSubmissionCdpAuthority
  readonly adapterLifecycle?: {
    lifecycle(target: string, status: 'active' | 'unavailable'): Promise<void>
    close(): Promise<void>
  }
  readonly transforms: readonly NativeResourceTransform[]
  readonly accountCapability?: NativeAccountCapabilityDescriptor
}
