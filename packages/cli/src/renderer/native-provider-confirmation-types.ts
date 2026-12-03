import type { PendingNativeProviderSelection } from './native-provider-selection-contracts.js'

export interface NativeProviderSubmitConfirmation {
  readonly confirmationId: string
  readonly expectedSelectionRevision: number
  readonly target: PendingNativeProviderSelection
  readonly threadId: string
  readonly logical?: Readonly<
    {
      recommended: 'linked' | 'fork'
      forkAvailable: boolean
      linkedAvailable: boolean
      legacyFreshPreference?: boolean
      chain?: LogicalChain
      channelBound?: boolean
      channelChallenge?: string
    }
  >
}
export interface LogicalChain {
  readonly links: readonly Readonly<{ source: string; destination: string; mode: 'linked' | 'fork' | 'fresh' }>[]
  readonly truncated: boolean
}

export type LogicalChoice = {
  mode: 'linked' | 'fork'
  remember?: 'conversation' | 'profile' | 'inherit'
  channelCode?: string
}
export interface ConfirmationWaiter {
  readonly confirmation: NativeProviderSubmitConfirmation
  readonly resolve: (confirmed: boolean | LogicalChoice) => void
}
