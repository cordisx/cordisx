import type { ChatExecutionRecord } from './chat-execution-preferences.js'

/** Old v1 readbacks cannot establish when an apparent applied state was observed. */
export function projectLegacyExecutionRecord(current: ChatExecutionRecord): ChatExecutionRecord {
  const result = structuredClone(current)
  const settings = result.override ?? {}
  if (
    (result.application === 'applied' || result.application === 'unknown')
    && result.code !== 'NATIVE_EFFECT_UNCERTAIN'
    && result.verifiedAppliedRevision !== result.revision
    && Object.values(settings).some(value => value !== undefined && value !== 'inherit')
  ) {
    const fields = new Set(result.nativeObservationFields ?? [])
    if (settings.execution !== undefined && settings.execution !== 'inherit' || settings.networkAccess !== undefined) {
      fields.add('sandbox')
    }
    if (settings.approval !== undefined && settings.approval !== 'inherit') fields.add('approvalPolicy')
    if (settings.effort !== undefined && settings.effort !== 'inherit') fields.add('reasoningEffort')
    if (settings.workMode !== undefined && settings.workMode !== 'inherit') fields.add('workMode')
    result.application = 'unknown'
    result.nativeObservationUnknown = true
    result.nativeObservationFields = [...fields]
    result.code = 'NATIVE_OBSERVATION_UNCONFIRMED'
  }
  return result
}
