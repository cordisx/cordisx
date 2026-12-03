import { diagnostic } from '../diagnostics/context.js'
import type { NativeSubmissionCompletionStage } from './native-submission-options.js'

export function nativeSubmissionStageReporter(onStage?: (stage: NativeSubmissionCompletionStage) => void) {
  let priorStageAt = performance.now()
  let priorStage: string | undefined
  return (stage: NativeSubmissionCompletionStage): void => {
    try {
      const now = performance.now()
      if (priorStage) {
        diagnostic({ event: 'startup-stage-end', phase: priorStage, elapsedMs: Math.round(now - priorStageAt) })
      }
      diagnostic({ event: 'startup-stage-start', phase: stage })
      priorStage = stage
      priorStageAt = now
      onStage?.(stage)
    } catch { /* Diagnostics must not change native submission startup. */ }
  }
}
