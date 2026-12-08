import { randomUUID } from 'node:crypto'
import type { SessionExecutionChoice } from '../session-execution-review.js'

const record = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined
type Reader = { request<R>(method: string, params: unknown): Promise<R> }
export type NativeExecutionChoice = {
  readonly choice: SessionExecutionChoice
  readonly profile: string
  readonly approval: 'never' | 'on-request'
  readonly reviewer: 'user' | 'auto_review'
}

/** Only the first-party service reads these public native catalogs. No raw policy objects enter a renderer. */
export async function readNativeExecutionChoices(server: Reader, cwd: string): Promise<NativeExecutionChoice[]> {
  const limits = await server.request<{ requirements?: unknown }>('configRequirements/read', {})
  if (!('requirements' in limits) || limits.requirements !== null && !record(limits.requirements)) return []
  const requirements = record(limits.requirements)
  const permits = (key: string, value: string) => {
    if (!requirements) return true
    if (!Object.hasOwn(requirements, key)) return false
    const allowed = requirements[key]
    return allowed === null || Array.isArray(allowed) && allowed.includes(value)
  }
  const profiles = await server.request<{ data?: unknown; nextCursor?: unknown }>('permissionProfile/list', {
    cwd,
    limit: 100,
  })
  if (!Array.isArray(profiles.data) || profiles.nextCursor !== null || profiles.data.length > 100) return []
  const parsed = profiles.data.map(record)
  if (
    parsed.some(row => typeof row?.id !== 'string' || typeof row.allowed !== 'boolean')
    || new Set(parsed.map(row => row!.id)).size !== parsed.length
  ) return []
  const allowed = new Set(parsed.filter(row => row!.allowed === true).map(row => row!.id))
  const choices: NativeExecutionChoice[] = []
  const offer = (
    profile: string,
    labelKind: SessionExecutionChoice['labelKind'],
    scope: SessionExecutionChoice['scope'],
    approval: NativeExecutionChoice['approval'],
    reviewer: NativeExecutionChoice['reviewer'],
  ) => {
    const sandbox = scope === 'full-access' ? 'danger-full-access' : scope
    if (
      !allowed.has(profile) || !permits('allowedSandboxModes', sandbox) || !permits('allowedApprovalPolicies', approval)
      || !permits('allowedApprovalsReviewers', reviewer)
    ) return
    choices.push({
      profile,
      approval,
      reviewer,
      choice: { id: randomUUID(), labelKind, scope, approval, reviewer: reviewer === 'user' ? 'user' : 'auto-review' },
    })
  }
  offer(':read-only', 'read-only', 'read-only', 'on-request', 'user')
  offer(':workspace', 'ask-user', 'workspace-write', 'on-request', 'user')
  offer(':workspace', 'ask-reviewer', 'workspace-write', 'on-request', 'auto_review')
  offer(':danger-full-access', 'full-access', 'full-access', 'never', 'user')
  // Custom profile names alone do not describe their filesystem and network reach.
  // Those profiles remain readable, and are configured by the native owner.
  return choices
}
