import { CdpHandshakeError, type CdpTarget } from './cdp-session.js'
import { CdpInstallationTargetRetiredError } from './cdp-installation-cleanup.js'
import { ProductionGraphNetworkError } from './production-graph-network.js'

export const MAX_STARTUP_TARGET_RETIREMENTS = 3
export const MAX_STARTUP_TRANSIENT_RETRIES = 3
export const STARTUP_TRANSIENT_RETRY_DELAY_MS = 250

export type TransientProductionInstallReason = 'document-lifecycle-aborted' | 'cdp-handshake-5xx'

export function transientProductionInstallReason(error: unknown): TransientProductionInstallReason | undefined {
  if (
    error instanceof ProductionGraphNetworkError
    && error.failure.canceled
    && error.failure.errorText === 'net::ERR_ABORTED'
  ) return 'document-lifecycle-aborted'
  if (
    error instanceof CdpHandshakeError
    && error.statusCode !== undefined
    && error.statusCode >= 500
    && error.statusCode < 600
  ) return 'cdp-handshake-5xx'
  return undefined
}

export interface StartupRetryDisposition {
  readonly kind: 'startup-retired' | 'secondary-retired' | 'startup-transient' | 'secondary-transient'
  readonly target: CdpTarget
  readonly reason?: TransientProductionInstallReason
  readonly statusCode?: number
  readonly count?: number
  readonly delayMs?: number
  readonly statusMessage: string
}

export interface StartupRetryContext {
  readonly error: unknown
  readonly launcherOwnedNativeTarget: boolean
  readonly attemptedReloadTarget: 'Vite' | 'production' | undefined
  readonly attemptedTarget: CdpTarget | undefined
  readonly isWorkspaceTarget: (target: CdpTarget) => boolean
  readonly ownedWorkspaceInstalled: boolean
  readonly installedCount: number
  readonly ownedHostExited: boolean
  readonly retiredStartupTargets: Set<string>
  readonly startupTransientRetries: number
  readonly secondaryTargetRetries: Map<string, number>
  readonly startupInstallationDeadline: number | undefined
  readonly now: number
}

/** Classify whether an owned production installation failure is a bounded transient startup race. */
export function classifyOwnedInstallRetry(input: StartupRetryContext): StartupRetryDisposition | undefined {
  if (!input.launcherOwnedNativeTarget || input.ownedHostExited) return undefined
  if (input.error instanceof CdpInstallationTargetRetiredError) {
    if (
      !input.ownedWorkspaceInstalled && input.isWorkspaceTarget(input.error.target)
      && input.retiredStartupTargets.size < MAX_STARTUP_TARGET_RETIREMENTS
      && input.startupInstallationDeadline !== undefined
      && input.now < input.startupInstallationDeadline
    ) {
      return {
        kind: 'startup-retired',
        target: input.error.target,
        count: input.retiredStartupTargets.size + 1,
        statusMessage: 'native workspace replaced during startup; waiting for its new renderer',
      }
    }
    if (input.ownedWorkspaceInstalled && (!input.isWorkspaceTarget(input.error.target) || input.installedCount > 0)) {
      return {
        kind: 'secondary-retired',
        target: input.error.target,
        statusMessage: 'secondary native target retired during installation; continuing',
      }
    }
    return undefined
  }
  const reason = transientProductionInstallReason(input.error)
  if (reason === undefined || input.attemptedReloadTarget !== 'production' || input.attemptedTarget === undefined) {
    return undefined
  }
  const statusCode = input.error instanceof CdpHandshakeError ? input.error.statusCode : undefined
  if (
    !input.ownedWorkspaceInstalled && input.isWorkspaceTarget(input.attemptedTarget)
    && input.startupTransientRetries < MAX_STARTUP_TRANSIENT_RETRIES
    && input.startupInstallationDeadline !== undefined
    && input.now < input.startupInstallationDeadline
  ) {
    return {
      kind: 'startup-transient',
      target: input.attemptedTarget,
      reason,
      ...(statusCode === undefined ? {} : { statusCode }),
      count: input.startupTransientRetries + 1,
      delayMs: Math.min(STARTUP_TRANSIENT_RETRY_DELAY_MS, Math.max(1, input.startupInstallationDeadline - input.now)),
      statusMessage: reason === 'cdp-handshake-5xx'
        ? 'native workspace CDP handshake returned transient server error during startup; retrying'
        : 'native workspace reloaded during production renderer bootstrap; retrying',
    }
  }
  if (input.ownedWorkspaceInstalled && (!input.isWorkspaceTarget(input.attemptedTarget) || input.installedCount > 0)) {
    const attempts = input.secondaryTargetRetries.get(input.attemptedTarget.id) ?? 0
    if (attempts < MAX_STARTUP_TRANSIENT_RETRIES) {
      return {
        kind: 'secondary-transient',
        target: input.attemptedTarget,
        reason,
        ...(statusCode === undefined ? {} : { statusCode }),
        count: attempts + 1,
        delayMs: STARTUP_TRANSIENT_RETRY_DELAY_MS,
        statusMessage: 'secondary native target hit transient installation error; retrying',
      }
    }
  }
  return undefined
}
