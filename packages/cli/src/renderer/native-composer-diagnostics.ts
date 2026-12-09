/** Fixed enums and timing only: never log request parameters or response contents. */
export const COMPOSER_DIAGNOSTIC_CHANNEL = 'cordisx-composer-timing-v1'
export const composerDiagnosticPhases = [
  'thread/read',
  'config/read',
  'model/list',
  'selection/read',
  'submission/read-wait',
  'refresh',
  'control',
  'permissions',
  'permissions/menu',
] as const
export const composerDiagnosticStates = [
  'ready',
  'failed',
  'timeout',
  'disposed',
  'pending',
  'cached',
  'stale',
  'degraded-last-good',
  'config-read-stalled',
] as const

export interface ConfigReadStallDetails {
  readonly consecutiveTimeouts: number
  readonly hasLastGood: boolean
  readonly threadReadHealthy: boolean
}

export function logComposerTiming(
  phase: typeof composerDiagnosticPhases[number],
  state: typeof composerDiagnosticStates[number],
  startedAt = performance.now(),
  details?: ConfigReadStallDetails,
): void {
  try {
    console.debug(
      COMPOSER_DIAGNOSTIC_CHANNEL,
      JSON.stringify({
        phase,
        state,
        elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
        ...(details === undefined ? {} : {
          consecutiveTimeouts: details.consecutiveTimeouts,
          hasLastGood: details.hasLastGood,
          threadReadHealthy: details.threadReadHealthy,
        }),
      }),
    )
  } catch { /* Diagnostics never affect composer readiness. */ }
}

export function logConfigReadStall(
  details: ConfigReadStallDetails,
  startedAt = performance.now(),
): void {
  logComposerTiming('config/read', 'config-read-stalled', startedAt, details)
}
