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

export function validNativeLogicalChoice(
  logical: NonNullable<NativeProviderSubmitConfirmation['logical']>,
  mode: 'linked' | 'fork' | undefined,
  remember?: 'conversation' | 'profile' | 'inherit',
  channelCode?: string,
) {
  return !(
    mode === 'fork' && !logical.forkAvailable || mode === 'linked' && !logical.linkedAvailable
    || mode !== undefined && !['linked', 'fork'].includes(mode)
    || remember !== undefined && !['conversation', 'profile', 'inherit'].includes(remember)
    || mode !== undefined && logical.channelBound
      && (mode === 'fork' || !channelCode || channelCode !== logical.channelChallenge
        || !/^[A-Za-z0-9_-]{32}$/u.test(channelCode))
    || !logical.channelBound && channelCode !== undefined
  )
}

export function resolveNativeLogicalChoice(
  waiter: ConfirmationWaiter | undefined,
  mode: 'linked' | 'fork' | undefined,
  remember?: 'conversation' | 'profile' | 'inherit',
  channelCode?: string,
) {
  const logical = waiter?.confirmation.logical
  if (!waiter || !logical || !validNativeLogicalChoice(logical, mode, remember, channelCode)) return undefined
  return () =>
    waiter.resolve(mode ? { mode, ...(remember ? { remember } : {}), ...(channelCode ? { channelCode } : {}) } : false)
}
