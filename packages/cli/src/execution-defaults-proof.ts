import { type ChatExecutionSettings, parseChatExecutionSettings } from './chat-execution-settings.js'

export interface ExecutionDefaultsProof {
  readonly version: 1
  readonly target: 'standalone' | 'native'
  readonly rendererId: string
  readonly profileId: string
  readonly ownerGeneration: string
  readonly requestId: string
  readonly decisionId: string
  readonly issuedAt: number
  readonly expectedRevision: number
  readonly settings: ChatExecutionSettings
}

/** Bind a Host-reviewed execution-default change to the exact owner and revision. */
export function normalizeExecutionDefaultsProof(
  value: unknown,
  target: 'standalone' | 'native',
): ExecutionDefaultsProof {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('execution-proof-invalid')
  const item = value as Record<string, unknown>
  const keys = [
    'version',
    'target',
    'rendererId',
    'profileId',
    'ownerGeneration',
    'requestId',
    'decisionId',
    'issuedAt',
    'expectedRevision',
    'settings',
  ]
  if (
    Object.keys(item).length !== keys.length || Object.keys(item).some(key => !keys.includes(key))
    || item.version !== 1 || item.target !== target
    || typeof item.rendererId !== 'string' || !/^[a-f0-9]{64}$/u.test(item.rendererId)
    || typeof item.profileId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(item.profileId)
    || typeof item.ownerGeneration !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(item.ownerGeneration)
    || typeof item.requestId !== 'string' || !/^[A-Za-z0-9-]{1,96}$/u.test(item.requestId)
    || typeof item.decisionId !== 'string' || !/^[a-f0-9]{64}$/u.test(item.decisionId)
    || !Number.isSafeInteger(item.issuedAt) || Number(item.issuedAt) < 0
    || !Number.isSafeInteger(item.expectedRevision) || Number(item.expectedRevision) < 0
    || !item.settings || typeof item.settings !== 'object' || Array.isArray(item.settings)
  ) throw new Error('execution-proof-invalid')
  const settings = parseChatExecutionSettings(item.settings)
  // Use a stable field order on both sides, regardless of form or JSON property order.
  return {
    version: 1,
    target,
    rendererId: item.rendererId,
    profileId: item.profileId,
    ownerGeneration: item.ownerGeneration,
    requestId: item.requestId,
    decisionId: item.decisionId,
    issuedAt: Number(item.issuedAt),
    expectedRevision: Number(item.expectedRevision),
    settings: {
      ...(settings.execution === undefined ? {} : { execution: settings.execution }),
      ...(settings.approval === undefined ? {} : { approval: settings.approval }),
      ...(settings.workMode === undefined ? {} : { workMode: settings.workMode }),
      ...(settings.effort === undefined ? {} : { effort: settings.effort }),
      ...(settings.networkAccess === undefined ? {} : { networkAccess: settings.networkAccess }),
    },
  }
}

export function executionDefaultsProofBytes(value: unknown, target: 'standalone' | 'native'): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    `cordisx.execution-defaults-proof/v1\n${JSON.stringify(normalizeExecutionDefaultsProof(value, target))}`,
  )
}
