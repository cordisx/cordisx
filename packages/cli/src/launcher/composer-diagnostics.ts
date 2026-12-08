import { nativeSubmitIssues } from '../renderer/adapter/native-submission-action-normalizer.js'
import { isNativeSendFailureCode } from '../renderer/native-send-failure.js'
import type { CdpSession } from './cdp-session.js'
import { bindDiagnostic } from '../diagnostics/context.js'
import {
  COMPOSER_DIAGNOSTIC_CHANNEL,
  composerDiagnosticPhases,
  composerDiagnosticStates,
} from '../renderer/native-composer-diagnostics.js'
import {
  SEND_DIAGNOSTIC_CHANNEL,
  sendDiagnosticMethods,
  sendDiagnosticPhases,
} from '../renderer/native-send-diagnostics.js'

/** Collect only bounded composer timing records into the owning launch journal. */
export function observeComposerDiagnostics(session: Pick<CdpSession, 'onEvent'>): () => void {
  const emit = bindDiagnostic()
  return session.onEvent('Runtime.consoleAPICalled', event => {
    const args = event.args as { value?: unknown }[] | undefined
    if (args?.[0]?.value === SEND_DIAGNOSTIC_CHANNEL && typeof args[1]?.value === 'string') {
      if (args[1].value.length > 512) return
      try {
        const value = JSON.parse(args[1].value) as Record<string, unknown>
        if (
          !sendDiagnosticPhases.includes(value.phase as typeof sendDiagnosticPhases[number])
          || !['pending', 'ready', 'failed'].includes(value.state as string)
          || !sendDiagnosticMethods.includes(value.method as typeof sendDiagnosticMethods[number])
          || typeof value.threadRef !== 'string' || !/^[a-f0-9]{20}$/u.test(value.threadRef)
          || typeof value.requestRef !== 'string' || !/^[a-f0-9-]{36}$/u.test(value.requestRef)
          || typeof value.elapsedMs !== 'number' || !Number.isFinite(value.elapsedMs)
          || value.elapsedMs < 0 || value.elapsedMs > 86_400_000
        ) return
        emit({
          event: 'send-stage',
          phase: value.phase as string,
          state: value.state as string,
          method: value.method as string,
          threadRef: value.threadRef,
          requestRef: value.requestRef,
          elapsedMs: value.elapsedMs,
          ...(value.phase === 'submission-refusal' && value.state === 'failed' && isNativeSendFailureCode(value.reason)
            ? { reason: value.reason }
            : {}),
          ...(value.phase === 'submission-refusal' && value.state === 'failed' && value.reason === 'CX-SEND-INTENT'
              && nativeSubmitIssues.some(issue => issue === value.outcome)
            ? { outcome: value.outcome as string }
            : {}),
        })
      } catch { /* Ignore unrelated or invalid console content. */ }
      return
    }
    if (
      args?.[0]?.value !== COMPOSER_DIAGNOSTIC_CHANNEL || typeof args[1]?.value !== 'string'
      || args[1].value.length > 256
    ) return
    try {
      const value = JSON.parse(args[1].value) as Record<string, unknown>
      if (
        !composerDiagnosticPhases.includes(value.phase as typeof composerDiagnosticPhases[number])
        || !composerDiagnosticStates.includes(value.state as typeof composerDiagnosticStates[number])
        || typeof value.elapsedMs !== 'number' || !Number.isFinite(value.elapsedMs)
        || value.elapsedMs < 0 || value.elapsedMs > 600_000
      ) return
      emit({
        event: 'composer-readiness',
        phase: value.phase as string,
        state: value.state as string,
        elapsedMs: value.elapsedMs,
      })
    } catch { /* Ignore unrelated or invalid console content. */ }
  })
}
