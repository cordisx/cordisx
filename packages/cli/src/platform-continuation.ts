import { validCreationSettings } from './platform-creation-settings.js'
import type { CordisXPlatformResult } from './platform-contracts.js'

export const CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1 =
  'cordisx.platform-continuation-preview-request/v1'
export const CORDISX_PLATFORM_CONTINUATION_DISCLOSURE_CONTRACT_V1 = 'cordisx.platform-continuation-disclosure/v1'
export const CORDISX_PLATFORM_CONTINUATION_REQUEST_CONTRACT_V1 = 'cordisx.platform-continuation-request/v1'
export const CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1 = 'cordisx.platform-continuation-result/v1'

export const CORDISX_CONTINUATION_HISTORY_CATEGORIES_V1 = [
  'user-text',
  'assistant-text',
  'plan',
  'command',
  'tool',
] as const

export const CORDISX_CONTINUATION_OMISSIONS_V1 = [
  'attachment',
  'raw-reasoning',
  'encrypted-reasoning',
  'unsupported',
  'not-authorized',
] as const

export type CordisXContinuationHistoryCategoryV1 = typeof CORDISX_CONTINUATION_HISTORY_CATEGORIES_V1[number]
export type CordisXPlatformContinuationOmissionV1 = typeof CORDISX_CONTINUATION_OMISSIONS_V1[number]
export type CordisXPlatformContinuationModeV1 = 'linked' | 'fork'

export interface PlatformContinuationSettingsV1 {
  readonly contract: 'cordisx.platform-creation-settings/v1'
  readonly schemaVersion: 1
  readonly reasoningEffort: string
}

export function validContinuationSettings(value: unknown): value is PlatformContinuationSettingsV1 {
  return validCreationSettings(value) && typeof value.reasoningEffort === 'string'
    && Object.keys(value).every(k => ['contract', 'schemaVersion', 'reasoningEffort'].includes(k))
}

/** Complete Platform session identity; never inferred from a display name. */
export interface CordisXPlatformContinuationSessionRefV1 {
  readonly providerId: string
  readonly remoteSessionId: string
}

/** Exact Platform model identity (the routing identity, not a display label). */
export interface CordisXPlatformContinuationModelRefV1 {
  readonly providerId: string
  readonly modelId: string
}

export interface CordisXPlatformContinuationEventsV1 {
  readonly contract: 'cordisx.platform-continuation-events/v1'
  readonly schemaVersion: 1
  readonly events: readonly {
    readonly operationId: string
    readonly occurredAt: string
    readonly direction: 'outgoing' | 'incoming'
    readonly mode: CordisXPlatformContinuationModeV1
    readonly peer?: CordisXPlatformContinuationSessionRefV1
    readonly targetModel?: CordisXPlatformContinuationModelRefV1
  }[]
  readonly truncated: boolean
}

/** Carries no actor, account, Channel, binding, tenant, profile, or consent field. */
export interface CordisXPlatformContinuationPreviewRequestV1 {
  readonly contract: typeof CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1
  readonly source: CordisXPlatformContinuationSessionRefV1
  readonly target: CordisXPlatformContinuationModelRefV1
  readonly settings?: PlatformContinuationSettingsV1
  readonly mode: CordisXPlatformContinuationModeV1
}

export interface CordisXPlatformContinuationDestinationInfoV1 {
  readonly runtimeId: string
  readonly runtimeLabel: string
  readonly serviceId: string
  readonly serviceLabel: string
}

export type CordisXPlatformContinuationDisclosureV1 =
  & {
    readonly contract: typeof CORDISX_PLATFORM_CONTINUATION_DISCLOSURE_CONTRACT_V1
    readonly source: CordisXPlatformContinuationSessionRefV1
    readonly target: CordisXPlatformContinuationModelRefV1
    readonly settings?: PlatformContinuationSettingsV1
    readonly destination: CordisXPlatformContinuationDestinationInfoV1
    readonly logicalConversationId: string
    readonly expectedRevision: number
    readonly omitted: readonly CordisXPlatformContinuationOmissionV1[]
    readonly handoff: 'none'
    readonly targetProviderMayReceive: true
    readonly disclosureDigest: string
  }
  & (
    | {
      readonly mode: 'linked'
      readonly historyCategories: readonly [
        CordisXContinuationHistoryCategoryV1,
        ...CordisXContinuationHistoryCategoryV1[],
      ]
    }
    | {
      readonly mode: 'fork'
      readonly inheritsHistory: true
    }
  )

export type CordisXPlatformContinuationRequestV1 =
  & {
    readonly contract: typeof CORDISX_PLATFORM_CONTINUATION_REQUEST_CONTRACT_V1
    readonly operationId: string
    readonly source: CordisXPlatformContinuationSessionRefV1
    readonly target: CordisXPlatformContinuationModelRefV1
    readonly settings?: PlatformContinuationSettingsV1
    readonly disclosureDigest: string
  }
  & (
    | {
      readonly mode: 'linked'
      readonly historyCategories: readonly [
        CordisXContinuationHistoryCategoryV1,
        ...CordisXContinuationHistoryCategoryV1[],
      ]
    }
    | {
      readonly mode: 'fork'
      readonly historyCategories?: never
    }
  )

export type CordisXPlatformContinuationResultV1 =
  | {
    readonly contract: typeof CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1
    readonly state: 'pending'
    readonly operationId: string
  }
  | {
    readonly contract: typeof CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1
    readonly state: 'applied'
    readonly settingsStatus?: 'applied'
    readonly operationId: string
    readonly destination: CordisXPlatformContinuationSessionRefV1
  }
  | {
    readonly contract: typeof CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1
    readonly state: 'rejected'
    readonly operationId: string
    readonly code: string
  }
  | {
    readonly contract: typeof CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1
    readonly state: 'unknown'
    readonly operationId: string
    readonly destination?: CordisXPlatformContinuationSessionRefV1
  }

export interface CordisXPlatformContinuationReconcileInputV1 {
  readonly operationId: string
}

export interface CordisXPlatformConversationContinuationV1 {
  preview(
    input: CordisXPlatformContinuationPreviewRequestV1,
  ): Promise<CordisXPlatformResult<CordisXPlatformContinuationDisclosureV1>>
  start(
    input: CordisXPlatformContinuationRequestV1,
  ): Promise<CordisXPlatformResult<CordisXPlatformContinuationResultV1>>
  reconcile(
    input: CordisXPlatformContinuationReconcileInputV1,
  ): Promise<CordisXPlatformResult<CordisXPlatformContinuationResultV1>>
}

const historyCategorySet: ReadonlySet<string> = new Set(CORDISX_CONTINUATION_HISTORY_CATEGORIES_V1)
const omissionSet: ReadonlySet<string> = new Set(CORDISX_CONTINUATION_OMISSIONS_V1)
const sha256HexPattern = /^[0-9a-f]{64}$/u

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  const keys = Object.keys(value)
  return keys.every((key) => allowed.includes(key))
}

function nonEmptyString(value: unknown, maxLength = 512): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength
}

function validProviderId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/u.test(value)
}

function validSessionRef(value: unknown): value is CordisXPlatformContinuationSessionRefV1 {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, ['providerId', 'remoteSessionId'])) return false
  return validProviderId(value.providerId) && nonEmptyString(value.remoteSessionId, 512)
}

function validModelRef(value: unknown): value is CordisXPlatformContinuationModelRefV1 {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, ['providerId', 'modelId'])) return false
  return validProviderId(value.providerId) && nonEmptyString(value.modelId, 512)
}

function validMode(value: unknown): value is CordisXPlatformContinuationModeV1 {
  return value === 'linked' || value === 'fork'
}

function validHistoryCategories(
  value: unknown,
): value is readonly [CordisXContinuationHistoryCategoryV1, ...CordisXContinuationHistoryCategoryV1[]] {
  if (!Array.isArray(value) || value.length === 0 || value.length > CORDISX_CONTINUATION_HISTORY_CATEGORIES_V1.length) {
    return false
  }
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string' || !historyCategorySet.has(item) || seen.has(item)) return false
    seen.add(item)
  }
  return true
}

function validOmissions(value: unknown): value is readonly CordisXPlatformContinuationOmissionV1[] {
  if (!Array.isArray(value) || value.length > CORDISX_CONTINUATION_OMISSIONS_V1.length) return false
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string' || !omissionSet.has(item) || seen.has(item)) return false
    seen.add(item)
  }
  return true
}

function validDestinationInfo(value: unknown): value is CordisXPlatformContinuationDestinationInfoV1 {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, ['runtimeId', 'runtimeLabel', 'serviceId', 'serviceLabel'])) {
    return false
  }
  return nonEmptyString(value.runtimeId, 256)
    && nonEmptyString(value.runtimeLabel, 256)
    && nonEmptyString(value.serviceId, 256)
    && nonEmptyString(value.serviceLabel, 256)
}

export function validPlatformContinuationPreviewRequest(
  value: unknown,
): value is CordisXPlatformContinuationPreviewRequestV1 {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, ['contract', 'source', 'target', 'mode', 'settings'])) return false
  return value.contract === CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1
    && validSessionRef(value.source)
    && validModelRef(value.target)
    && validMode(value.mode)
    && (value.settings === undefined || validContinuationSettings(value.settings))
}

export function validPlatformContinuationRequest(
  value: unknown,
): value is CordisXPlatformContinuationRequestV1 {
  if (!isPlainRecord(value)) return false
  if (value.contract !== CORDISX_PLATFORM_CONTINUATION_REQUEST_CONTRACT_V1) return false
  if (
    !nonEmptyString(value.operationId, 128)
    || !validSessionRef(value.source)
    || !validModelRef(value.target)
    || value.settings !== undefined && !validContinuationSettings(value.settings)
    || typeof value.disclosureDigest !== 'string'
    || !sha256HexPattern.test(value.disclosureDigest)
  ) {
    return false
  }
  if (value.mode === 'linked') {
    return hasOnlyKeys(value, [
      'contract',
      'operationId',
      'source',
      'target',
      'mode',
      'historyCategories',
      'disclosureDigest',
      'settings',
    ]) && validHistoryCategories(value.historyCategories)
  }
  if (value.mode === 'fork') {
    return hasOnlyKeys(value, [
      'contract',
      'operationId',
      'source',
      'target',
      'mode',
      'disclosureDigest',
      'settings',
    ]) && !('historyCategories' in value)
  }
  return false
}

export function validPlatformContinuationReconcileInput(
  value: unknown,
): value is CordisXPlatformContinuationReconcileInputV1 {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, ['operationId'])) return false
  return nonEmptyString(value.operationId, 128)
}

export function validPlatformContinuationDisclosure(
  value: unknown,
): value is CordisXPlatformContinuationDisclosureV1 {
  if (!isPlainRecord(value)) return false
  if (value.contract !== CORDISX_PLATFORM_CONTINUATION_DISCLOSURE_CONTRACT_V1) return false
  if (
    !validSessionRef(value.source)
    || !validModelRef(value.target)
    || value.settings !== undefined && !validContinuationSettings(value.settings)
    || !validDestinationInfo(value.destination)
    || !nonEmptyString(value.logicalConversationId, 512)
    || typeof value.expectedRevision !== 'number'
    || !Number.isInteger(value.expectedRevision)
    || value.expectedRevision < 0
    || !validOmissions(value.omitted)
    || value.handoff !== 'none'
    || value.targetProviderMayReceive !== true
    || typeof value.disclosureDigest !== 'string'
    || !sha256HexPattern.test(value.disclosureDigest)
  ) {
    return false
  }
  if (value.mode === 'linked') {
    return hasOnlyKeys(value, [
      'contract',
      'source',
      'target',
      'destination',
      'logicalConversationId',
      'expectedRevision',
      'mode',
      'historyCategories',
      'omitted',
      'handoff',
      'targetProviderMayReceive',
      'disclosureDigest',
      'settings',
    ]) && validHistoryCategories(value.historyCategories)
  }
  if (value.mode === 'fork') {
    return hasOnlyKeys(value, [
      'contract',
      'source',
      'target',
      'destination',
      'logicalConversationId',
      'expectedRevision',
      'mode',
      'inheritsHistory',
      'omitted',
      'handoff',
      'targetProviderMayReceive',
      'disclosureDigest',
      'settings',
    ]) && value.inheritsHistory === true
  }
  return false
}

export function validPlatformContinuationResult(
  value: unknown,
): value is CordisXPlatformContinuationResultV1 {
  if (!isPlainRecord(value)) return false
  if (value.contract !== CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1) return false
  if (!nonEmptyString(value.operationId, 128)) return false
  switch (value.state) {
    case 'pending':
      return hasOnlyKeys(value, ['contract', 'state', 'operationId'])
    case 'applied':
      return hasOnlyKeys(value, ['contract', 'state', 'operationId', 'destination', 'settingsStatus'])
        && (value.settingsStatus === undefined || value.settingsStatus === 'applied')
        && validSessionRef(value.destination)
    case 'rejected':
      return hasOnlyKeys(value, ['contract', 'state', 'operationId', 'code'])
        && nonEmptyString(value.code, 128)
    case 'unknown':
      return hasOnlyKeys(value, ['contract', 'state', 'operationId', 'destination'])
        && (value.destination === undefined || validSessionRef(value.destination))
    default:
      return false
  }
}

export function canonicalContinuationCategories(
  categories: readonly CordisXContinuationHistoryCategoryV1[],
): readonly [CordisXContinuationHistoryCategoryV1, ...CordisXContinuationHistoryCategoryV1[]] | undefined {
  const unique = new Set(categories)
  const ordered = CORDISX_CONTINUATION_HISTORY_CATEGORIES_V1.filter((category) => unique.has(category))
  if (ordered.length === 0) return undefined
  return ordered as [CordisXContinuationHistoryCategoryV1, ...CordisXContinuationHistoryCategoryV1[]]
}

export function canonicalContinuationOmissions(
  omissions: Iterable<CordisXPlatformContinuationOmissionV1>,
): readonly CordisXPlatformContinuationOmissionV1[] {
  const unique = new Set(omissions)
  return CORDISX_CONTINUATION_OMISSIONS_V1.filter((omission) => unique.has(omission))
}
