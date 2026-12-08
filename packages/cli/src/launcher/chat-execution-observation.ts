import { isDeepStrictEqual } from 'node:util'
import {
  type ChatExecutionSettings,
  executionSettingsMatch,
  observedExecutionSettings,
} from '../chat-execution-settings.js'
import type { ChatExecutionRecord } from './chat-execution-preferences.js'

type NativeObservationField = NonNullable<ChatExecutionRecord['nativeObservationFields']>[number]

const DIRECT_OBSERVATION_FIELDS = ['model', 'modelProvider', 'cwd', 'serviceTier', 'approvalsReviewer'] as const
const SAFE_EQUIVALENT_OBSERVATION_FIELDS = new Set([
  'sandboxPolicy',
  'sandbox',
  'approvalPolicy',
  'effort',
  'reasoningEffort',
])

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

export const hasExecutionTarget = (settings: ChatExecutionSettings) =>
  Object.values(settings).some(value => value !== undefined && value !== 'inherit')

export function collectNativeObservationFields(native: Record<string, unknown>): NativeObservationField[] {
  const fields: NativeObservationField[] = []
  if (native.sandboxPolicy != null || native.sandbox != null || native.activePermissionProfile != null) {
    fields.push('sandbox')
  }
  if (native.approvalPolicy != null) fields.push('approvalPolicy')
  if (native.effort != null || native.reasoningEffort != null) fields.push('reasoningEffort')
  if (asRecord(native.collaborationMode).mode != null) fields.push('workMode')
  for (const field of DIRECT_OBSERVATION_FIELDS) {
    if (native[field] !== undefined) fields.push(field)
  }
  return fields
}

export function applyInvalidatedObservation(
  record: ChatExecutionRecord,
  native: Record<string, unknown>,
  fields: readonly NativeObservationField[],
): void {
  record.nativeObservationUnknown = true
  record.nativeObservationFields = [...new Set([...(record.nativeObservationFields ?? []), ...fields])]
  const effective = { ...record.effective }
  if (native.sandboxPolicy != null || native.sandbox != null || native.activePermissionProfile != null) {
    delete effective.sandbox
    delete effective.activePermissionProfile
  }
  if (native.approvalPolicy != null) delete effective.approvalPolicy
  if (native.effort != null || native.reasoningEffort != null) delete effective.reasoningEffort
  if (asRecord(native.collaborationMode).mode != null) delete effective.workMode
  for (const field of DIRECT_OBSERVATION_FIELDS) {
    if (native[field] !== undefined) delete effective[field]
  }
  if (record.modelSelection && (native.model !== undefined || native.modelProvider !== undefined)) {
    record.modelSelection = { status: 'unknown' }
  }
  record.effective = effective
  if (record.application === 'applied') record.application = 'unknown'
  if (record.code !== 'NATIVE_EFFECT_UNCERTAIN') record.code = 'NATIVE_OBSERVATION_UNCONFIRMED'
}

export function applyNativeObservation(
  record: ChatExecutionRecord,
  native: Record<string, unknown>,
  confirmation: Record<string, unknown>,
): boolean {
  const before = structuredClone(record)
  const observedFields = new Set(collectNativeObservationFields(native))
  if (record.nativeObservationFields) {
    const observedEffort = native.reasoningEffort ?? native.effort
    if (
      record.nativeObservationFields.includes('reasoningEffort') && record.override?.effort !== undefined
      && typeof observedEffort === 'string' && /^[a-z][a-z0-9-]{0,31}$/u.test(observedEffort)
      && record.code !== 'NATIVE_EFFECT_UNCERTAIN'
    ) {
      // The authenticated native observation replaces the stale saved
      // effort; it must not be replayed on the following send.
      record.override = { ...record.override, effort: observedEffort }
    }
    record.nativeObservationFields = record.nativeObservationFields.filter(field => !observedFields.has(field))
    if (!record.nativeObservationFields.length) {
      delete record.nativeObservationFields
      delete record.nativeObservationUnknown
      if (record.code === 'NATIVE_OBSERVATION_UNCONFIRMED') delete record.code
    }
  }
  const effective = { ...record.effective }
  for (
    const field of [
      'model',
      'modelProvider',
      'cwd',
      'approvalPolicy',
      'approvalsReviewer',
      'activePermissionProfile',
      'serviceTier',
    ]
  ) {
    if (native[field] !== undefined) effective[field] = native[field]
  }
  if (native.sandboxPolicy !== undefined) effective.sandbox = native.sandboxPolicy
  if (native.sandbox !== undefined) effective.sandbox = native.sandbox
  if (native.effort !== undefined) effective.reasoningEffort = native.effort
  if (native.reasoningEffort !== undefined) effective.reasoningEffort = native.reasoningEffort
  if (asRecord(native.collaborationMode).mode) effective.workMode = asRecord(native.collaborationMode).mode
  record.effective = effective
  if (record.modelSelection && (native.model !== undefined || native.modelProvider !== undefined)) {
    if (typeof native.model === 'string' && typeof native.modelProvider === 'string') {
      record.modelSelection = { status: 'confirmed', providerId: native.modelProvider, model: native.model }
    } else if (
      record.modelSelection.status === 'confirmed' && (
        native.model !== undefined && native.model !== record.modelSelection.model
        || native.modelProvider !== undefined && native.modelProvider !== record.modelSelection.providerId
      )
    ) {
      record.modelSelection = { status: 'unknown' }
    }
  }
  if (!record.override) {
    record.capturedDefaults = { ...record.capturedDefaults, ...observedExecutionSettings(effective) }
  }
  if (
    record.application !== 'saved' && record.code !== 'NATIVE_EFFECT_UNCERTAIN'
    && !record.nativeObservationUnknown
    && executionSettingsMatch(
      record.submittedSettings ?? { ...record.pendingCreation, ...record.override },
      confirmation,
    )
  ) {
    record.application = 'applied'
    record.appliedRevision = record.revision
    if (hasExecutionTarget(record.submittedSettings ?? { ...record.pendingCreation, ...record.override })) {
      record.verifiedAppliedRevision = record.revision
    }
    delete record.code
  }
  // Only identical, execution-only observations are harmless. Unknown
  // fields and changes to model, provider, cwd or named profiles remain
  // material even when their display projection did not change.
  return Object.keys(native).length > 0
    && Object.entries(native).every(([field, entry]) =>
      entry === undefined || SAFE_EQUIVALENT_OBSERVATION_FIELDS.has(field)
    )
    && isDeepStrictEqual(before, record)
}
