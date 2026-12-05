/** Observe fixed process lifecycle metadata; delivery decisions do not depend on this channel. */
export function nativeLifecycleDiagnostics(nativeInvocationId, childPid, emitDiagnostic) {
  const nativeStartedAt = performance.now()
  let nativeObservation = 0
  let initialized = false
  let firstClosingPhase
  let nativeExitCode
  let nativeExitSignal
  return (phase, details = {}) => {
    if (
      firstClosingPhase === undefined
      && [
        'desktop-input-ended',
        'child-exited',
        'child-spawn-failed',
        'child-input-error',
        'desktop-output-error',
        'control-closed',
        'control-error',
        'control-authentication-failed',
      ].includes(phase)
    ) firstClosingPhase = phase
    if (phase === 'initialize-response') initialized = details.verified === true
    if (phase === 'child-exited') {
      nativeExitCode = details.exitCode
      nativeExitSignal = details.signal
    }
    // Fixed metadata only. stderr preserves terminal ordering if the existing control socket is already closed.
    const event = {
      event: 'model-native-lifecycle',
      method: 'app-server-stdio',
      requestRef: nativeInvocationId,
      sourcePid: process.pid,
      childPid: childPid(),
      phase,
      count: ++nativeObservation,
      elapsedMs: Math.round(performance.now() - nativeStartedAt),
      state: firstClosingPhase === undefined ? initialized ? 'initialized' : 'starting' : 'closing',
      reason: firstClosingPhase ?? 'none',
      verified: initialized,
      exitCode: nativeExitCode,
      signal: nativeExitSignal,
      ...details,
    }
    try {
      process.stderr.write(`[cordisx-native] ${JSON.stringify(event)}\n`, () => {})
      emitDiagnostic(event)
    } catch { /* Observation never controls native transport. */ }
  }
}
