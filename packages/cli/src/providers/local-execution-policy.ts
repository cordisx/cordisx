import { randomUUID } from 'node:crypto'
import type { PlatformExecutionPolicyV1 } from '@cordisx/protocol/platform-execution-policy/v1'

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined

function project(raw: Record<string, unknown>, sandbox: unknown): PlatformExecutionPolicyV1 | undefined {
  const policy = record(sandbox)
  const scope = policy?.type === 'dangerFullAccess'
    ? 'full-access'
    : policy?.type === 'workspaceWrite'
    ? 'workspace-write'
    : policy?.type === 'readOnly'
    ? 'read-only'
    : policy?.type === 'externalSandbox'
    ? 'custom'
    : undefined
  const ask = raw.approvalPolicy
  const approval = ask === 'on-request' || ask === 'untrusted' || ask === 'never' || ask === 'on-failure'
    ? ask
    : record(record(ask)?.granular)
    ? 'custom'
    : undefined
  if (!scope || !approval) return undefined
  const reviewer = raw.approvalsReviewer === 'user'
    ? 'user'
    : raw.approvalsReviewer === 'auto_review'
    ? 'auto-review'
    : raw.approvalsReviewer === 'guardian_subagent'
    ? 'guardian'
    : undefined
  return {
    contract: 'cordisx.platform-execution-policy/v1',
    schemaVersion: 1,
    access: 'observed',
    scope,
    approval,
    ...(reviewer ? { reviewer } : {}),
    ...(typeof policy?.networkAccess === 'boolean' ? { networkAccess: policy.networkAccess } : {}),
    ...(typeof record(raw.activePermissionProfile)?.id === 'string'
      ? {
        namedProfile: true,
        profileKind:
          [':read-only', ':workspace', ':danger-full-access'].includes(String(record(raw.activePermissionProfile)?.id))
            ? 'built-in' as const
            : 'custom' as const,
      }
      : {}),
  }
}

interface Observation {
  readonly id: string
  readonly sequence: number
  readonly settingsSequence: number
  readonly cwd?: string
  readonly model?: string
  readonly profile?: string
  readonly policy?: PlatformExecutionPolicyV1
}

/** The provider owns one cache per native connection. Readback never wakes an idle runtime. */
export class LocalExecutionPolicy {
  private readonly observations = new Map<string, Observation>()
  private eviction = 0
  private sequence = 0

  constructor(private readonly sourceProvider: string) {}

  revision() {
    return this.sequence
  }

  private store(id: string, settings?: Record<string, unknown>, sandbox?: unknown) {
    const current = settings?.modelProvider === this.sourceProvider ? settings : undefined
    const policy = current && project(current, sandbox)
    this.observations.delete(id)
    this.observations.set(id, {
      id: randomUUID(),
      sequence: ++this.sequence,
      settingsSequence: this.sequence,
      ...(policy && typeof current?.cwd === 'string' && typeof current.model === 'string'
        ? {
          cwd: current.cwd,
          model: current.model,
          policy,
          ...(typeof record(current.activePermissionProfile)?.id === 'string'
            ? { profile: record(current.activePermissionProfile)!.id as string }
            : {}),
        }
        : {}),
    })
    if (this.observations.size > 512) {
      const first = this.observations.keys().next().value!
      this.eviction = this.sequence
      this.observations.delete(first)
    }
  }

  notification(method: string, value: unknown) {
    const params = record(value)
    if (typeof params?.threadId !== 'string') return
    if (method === 'thread/settings/updated') {
      const settings = record(params.threadSettings)
      this.store(params.threadId, settings, settings?.sandboxPolicy)
    } else if (
      method === 'thread/closed' || method === 'thread/archived' || method === 'thread/deleted'
      || method === 'thread/status/changed' && record(params.status)?.type === 'notLoaded'
    ) {
      this.store(params.threadId)
    } else if (
      method === 'turn/started' || method === 'thread/status/changed' && record(params.status)?.type !== 'idle'
    ) {
      const previous = this.observations.get(params.threadId)
      if (previous?.policy) {
        // A turn may start while permission choices are being fetched. Retain its last observed
        // settings for display and revoke offers issued before this native activity boundary.
        this.observations.set(params.threadId, { ...previous, id: randomUUID(), sequence: ++this.sequence })
      }
    }
  }

  response(value: unknown, since: number) {
    const result = record(value)
    const thread = record(result?.thread)
    if (typeof thread?.id !== 'string' || !result) return
    const latest = this.observations.get(thread.id)
    // A newer native observation may arrive before the response to start/resume/fork.
    if ((latest?.sequence ?? this.eviction) > since) return
    if (thread.modelProvider !== this.sourceProvider || result.cwd !== thread.cwd) {
      this.store(thread.id)
      return
    }
    this.store(thread.id, result, result.sandbox)
  }

  read(
    thread: { readonly id?: unknown; readonly cwd?: unknown; readonly model?: unknown; readonly status?: unknown },
    reviewable = false,
    readStarted = this.sequence,
  ) {
    if (typeof thread.id !== 'string' || record(thread.status)?.type === 'notLoaded') return {}
    const observed = this.observations.get(thread.id)
    return observed?.policy && observed.cwd === thread.cwd && observed.model === thread.model
      ? {
        executionPolicy: reviewable && observed.sequence <= readStarted
            && ['idle', 'active'].includes(String(record(thread.status)?.type))
          ? { ...observed.policy, review: { observationId: observed.id } }
          : observed.policy,
      }
      : {}
  }

  target(id: string, observationId: string) {
    const observed = this.observations.get(id)
    return observed?.id === observationId && observed.model && observed.cwd
      ? { model: observed.model, modelProvider: this.sourceProvider, cwd: observed.cwd }
      : undefined
  }

  settingsRevision(id: string) {
    return this.observations.get(id)?.settingsSequence
  }

  matches(id: string, observed: string) {
    return this.observations.get(id)?.id === observed
  }

  confirms(
    id: string,
    previous: number | undefined,
    target: import('./local-execution-choices.js').NativeExecutionChoice,
  ) {
    const observed = this.observations.get(id)
    return observed !== undefined && (previous === undefined || observed.settingsSequence > previous)
      && observed.profile === target.profile
      && observed.policy?.scope === target.choice.scope
      && observed.policy.approval === target.choice.approval && observed.policy.reviewer === target.choice.reviewer
  }

  clear() {
    this.observations.clear()
    this.eviction = ++this.sequence
  }
}
