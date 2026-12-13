import { randomUUID } from 'node:crypto'
import type { SshWorkspacesSnapshot } from '../cli/service-ssh-workspaces.js'
import { parseMeshProviderId } from '../mesh/protocol-v1.js'
import { isCodexThreadLockedMessage } from '../providers/codex-rpc-error-classification.js'
import type {
  CordisXCreationSettings,
  CordisXModelDescriptor,
  CordisXPlatformDiagnostic,
  CordisXSessionProjection,
  CordisXSessionSummary,
} from '../platform-contracts.js'
import type { CordisXPlatformAdapter } from '../renderer/platform/platform-service.js'
import type { ControlPlaneAidenRuntime } from './aiden-acp-runtime.js'
import {
  CONTROL_PLANE_RUNTIMES,
  controlPlaneError,
  type ControlPlaneErrorCodeV1,
  type ControlPlaneModelCapabilityV1,
  type ControlPlaneReasoningEffortV1,
  type ControlPlaneResultV1,
  type ControlPlaneRuntimeCapabilitiesV1,
  type ControlPlaneRuntimeDescriptorV1,
  type ControlPlaneRuntimeIdV1,
  type ControlPlaneRuntimesListResultV1,
  type ControlPlaneRuntimeTargetV1,
  type ControlPlaneSshWorkspaceSummaryV1,
  type ControlPlaneTaskDetailV1,
  type ControlPlaneTaskEventEnvelopeV1,
  type ControlPlaneTaskGetResultV1,
  type ControlPlaneTaskLookupV1,
  type ControlPlaneTaskSummaryV1,
  type ControlPlaneWorkspaceBindingV1,
  formatTaskId,
  isControlPlaneEffort,
  isControlPlaneRuntimeId,
  parseTaskId,
  runtimeDisplayLabel,
} from './contracts.js'

export interface ControlPlanePlatformSource extends CordisXPlatformAdapter {
  sshWorkspaceStatuses?(): SshWorkspacesSnapshot
}

export async function listControlPlaneRuntimes(deps: {
  readonly platform: ControlPlanePlatformSource | undefined
  readonly aiden: ControlPlaneAidenRuntime
  readonly sshWorkspaces: readonly ControlPlaneSshWorkspaceSummaryV1[]
}): Promise<ControlPlaneResultV1<ControlPlaneRuntimesListResultV1>> {
  const sshMap = new Map(deps.sshWorkspaces.map(ws => [ws.id, ws]))

  const [platformCatalog, aidenTargets] = await Promise.all([
    deps.platform?.listRuntimeTargets
      ? deps.platform.listRuntimeTargets()
      : Promise.resolve(undefined),
    deps.aiden.listTargets(),
  ])

  const targets: ControlPlaneRuntimeTargetV1[] = []
  if (platformCatalog?.ok) {
    for (const item of platformCatalog.value.targets) {
      const runtimeId = isControlPlaneRuntimeId(item.runtimeId)
        ? item.runtimeId
        : inferRuntimeId(item.model.ref.providerId)
      const ssh = sshMap.get(item.model.ref.providerId)
      const workspace: ControlPlaneWorkspaceBindingV1 | undefined = item.workspace?.kind === 'ssh'
        ? {
          kind: 'ssh',
          workspaceId: ssh?.id ?? item.serviceId,
          cwd: item.workspace.cwd,
          ...(ssh
            ? { label: ssh.label, host: ssh.host, port: ssh.port, user: ssh.user }
            : {}),
        }
        : undefined
      targets.push({
        runtimeId,
        runtimeLabel: item.runtimeLabel || runtimeDisplayLabel(runtimeId),
        providerId: item.model.ref.providerId,
        serviceId: item.serviceId,
        serviceLabel: item.serviceLabel,
        ...(workspace ? { workspace } : {}),
        model: projectModelCapability(item.model),
      })
    }
  }
  const seenKeys = new Set(targets.map(item => `${item.providerId}\0${item.model.modelId}`))
  for (const aidenTarget of aidenTargets.targets) {
    const key = `${aidenTarget.providerId}\0${aidenTarget.model.modelId}`
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    targets.push(aidenTarget)
  }

  const runtimes: ControlPlaneRuntimeDescriptorV1[] = CONTROL_PLANE_RUNTIMES.map(runtimeId => {
    const hasTargets = targets.some(target => target.runtimeId === runtimeId)
    const diagnostic = runtimeId === 'aiden' && !hasTargets
      ? aidenTargets.diagnostic
      : !hasTargets && platformCatalog && !platformCatalog.ok
      ? platformCatalog.error.message
      : !hasTargets
      ? `No configured model service or CLI adapter is currently active for ${runtimeDisplayLabel(runtimeId)}`
      : undefined
    return {
      runtimeId,
      label: runtimeDisplayLabel(runtimeId),
      state: hasTargets ? 'ready' : 'unavailable',
      capabilities: runtimeCapabilities(runtimeId),
      ...(diagnostic ? { diagnostic } : {}),
    }
  })

  return {
    contract: 'cordisx.control-plane.runtimes/v1',
    schemaVersion: 1,
    ok: true,
    runtimes,
    targets,
    sshWorkspaces: deps.sshWorkspaces,
  }
}

export async function resolveControlPlaneTaskReference(
  lookup: ControlPlaneTaskLookupV1,
  deps: {
    readonly platform: ControlPlanePlatformSource | undefined
    readonly aiden: ControlPlaneAidenRuntime
    readonly listRuntimes: () => Promise<ControlPlaneResultV1<ControlPlaneRuntimesListResultV1>>
  },
): Promise<
  ControlPlaneResultV1<{
    readonly ok: true
    readonly providerId: string
    readonly sessionId: string
    readonly runtimeId: ControlPlaneRuntimeIdV1
  }>
> {
  if (!lookup || typeof lookup !== 'object') {
    return controlPlaneError('invalid-request', 'Task lookup parameters are required')
  }
  if (lookup.runtimeId !== undefined && !isControlPlaneRuntimeId(lookup.runtimeId)) {
    return controlPlaneError('invalid-request', `Unsupported runtimeId: ${String(lookup.runtimeId)}`)
  }
  if (typeof lookup.taskId === 'string' && lookup.taskId.trim() !== '') {
    const parsed = parseTaskId(lookup.taskId.trim())
    if (!parsed) {
      return controlPlaneError(
        'invalid-request',
        `Invalid taskId "${lookup.taskId}"; expected "<providerId>::<sessionId>"`,
      )
    }
    if (lookup.providerId && lookup.providerId !== parsed.providerId) {
      return controlPlaneError('invalid-request', 'Conflicting taskId and providerId')
    }
    if (lookup.sessionId && lookup.sessionId !== parsed.sessionId) {
      return controlPlaneError('invalid-request', 'Conflicting taskId and sessionId')
    }
    const runtimeId = inferRuntimeId(parsed.providerId, lookup.runtimeId)
    return { ok: true, providerId: parsed.providerId, sessionId: parsed.sessionId, runtimeId }
  }
  const sessionId = typeof lookup.sessionId === 'string' ? lookup.sessionId.trim() : ''
  if (!sessionId) {
    return controlPlaneError('invalid-request', 'Specify either taskId ("<providerId>::<sessionId>") or sessionId')
  }
  if (typeof lookup.providerId === 'string' && lookup.providerId.trim() !== '') {
    const providerId = lookup.providerId.trim()
    return { ok: true, providerId, sessionId, runtimeId: inferRuntimeId(providerId, lookup.runtimeId) }
  }

  const matches: { providerId: string; runtimeId: ControlPlaneRuntimeIdV1 }[] = []
  if ((!lookup.runtimeId || lookup.runtimeId === 'aiden') && await deps.aiden.hasSession(sessionId)) {
    matches.push({ providerId: deps.aiden.providerId, runtimeId: 'aiden' })
  }

  const platform = deps.platform
  if (platform) {
    const page = await platform.listTasks({ searchTerm: sessionId, includeArchived: true, limit: 50 })
    if (page.ok) {
      for (const item of page.value.sessions) {
        const itemRuntime = inferRuntimeId(item.ref.providerId, item.runtimeId)
        if (item.ref.remoteSessionId === sessionId && (!lookup.runtimeId || itemRuntime === lookup.runtimeId)) {
          if (!matches.some(m => m.providerId === item.ref.providerId)) {
            matches.push({ providerId: item.ref.providerId, runtimeId: itemRuntime })
          }
        }
      }
    }
    if (matches.length === 0) {
      const catalog = await deps.listRuntimes()
      const candidateProviders = catalog.ok
        ? [
          ...new Set(
            catalog.targets
              .filter(target =>
                target.providerId !== deps.aiden.providerId
                && (!lookup.runtimeId || target.runtimeId === lookup.runtimeId)
              )
              .map(target => target.providerId),
          ),
        ]
        : []
      for (const providerId of candidateProviders) {
        const read = await platform.readTask({ session: { providerId, remoteSessionId: sessionId } })
        if (read.ok) {
          matches.push({ providerId, runtimeId: inferRuntimeId(providerId, read.value.runtimeId) })
        }
      }
    }
  }

  if (matches.length === 0) {
    return controlPlaneError('task-not-found', `Task session "${sessionId}" was not found`)
  }
  if (matches.length > 1) {
    return controlPlaneError(
      'invalid-request',
      `Session "${sessionId}" exists under multiple providers (${
        matches.map(m => m.providerId).join(', ')
      }); pass taskId "<provider>::<session>" or providerId`,
    )
  }
  return { ok: true, providerId: matches[0]!.providerId, sessionId, runtimeId: matches[0]!.runtimeId }
}

export function inferRuntimeId(providerId: string, declaredRuntimeId?: string): ControlPlaneRuntimeIdV1 {
  if (isControlPlaneRuntimeId(declaredRuntimeId)) return declaredRuntimeId
  const parsedMesh = parseMeshProviderId(providerId)
  const effectiveId = parsedMesh ? parsedMesh.remoteProviderId : providerId
  if (effectiveId === 'acp-aiden' || effectiveId === 'aiden-local') return 'aiden'
  if (effectiveId === 'agy-local' || effectiveId === 'agy' || effectiveId.startsWith('acp-agy-')) return 'agy'
  if (
    effectiveId === 'claude-code-local' || effectiveId === 'claude-code'
    || effectiveId.startsWith('acp-claude-code-')
  ) return 'claude-code'
  if (effectiveId.startsWith('acp-dsh-')) return 'dsh'
  return 'codex'
}

export function runtimeCapabilities(runtimeId: ControlPlaneRuntimeIdV1): ControlPlaneRuntimeCapabilitiesV1 {
  return {
    create: true,
    send: true,
    steer: runtimeId === 'codex',
    interrupt: true,
    resume: true,
    events: true,
    sshWorkspace: runtimeId === 'codex',
  }
}

export function projectModelCapability(descriptor: CordisXModelDescriptor): ControlPlaneModelCapabilityV1 {
  const features = descriptor.features ?? []
  const efforts = features
    .filter(item => item.startsWith('reasoning-effort/'))
    .map(item => item.slice('reasoning-effort/'.length))
    .filter(isControlPlaneEffort)
  const advertisedDefault = features
    .find(item => item.startsWith('default-reasoning-effort/'))
    ?.slice('default-reasoning-effort/'.length)
  const defaultReasoningEffort = isControlPlaneEffort(advertisedDefault) && efforts.includes(advertisedDefault)
    ? advertisedDefault
    : efforts.includes('medium')
    ? 'medium'
    : efforts[0]
  const supportsFastMode = features.includes('fast-mode/v1')
  const supportsImageInput = features.includes('image') || features.includes('turn-input-images/v1')
    ? true
    : features.includes('turn-input-images-unsupported/v1')
    ? false
    : undefined
  return {
    modelId: descriptor.ref.modelId,
    label: descriptor.label,
    ...(descriptor.isDefault ? { isDefault: true } : {}),
    ...(supportsFastMode ? { supportsFastMode: true } : {}),
    ...(supportsImageInput !== undefined ? { supportsImageInput } : {}),
    ...(efforts.length > 0
      ? {
        reasoningEfforts: efforts,
        defaultReasoningEffort: defaultReasoningEffort!,
      }
      : {}),
  }
}

export function mapPlatformErrorCode(diagnostic: CordisXPlatformDiagnostic): ControlPlaneErrorCodeV1 {
  switch (diagnostic.code) {
    case 'invalid-request':
      return 'invalid-request'
    case 'invalid-provider':
      return 'provider-unavailable'
    case 'invalid-model':
      return 'model-unavailable'
    case 'task-not-found':
      return 'task-not-found'
    case 'turn-not-found':
      return 'turn-not-active'
    case 'adapter-read-only':
      return 'unsupported-operation'
    case 'adapter-unavailable':
      return isCodexThreadLockedMessage(diagnostic.message) ? 'task-busy' : 'runtime-unavailable'
    case 'current-connection-client-unavailable':
      return 'runtime-unavailable'
    default:
      return diagnostic.message.includes('RESULT_UNKNOWN') ? 'reconciliation-required' : 'internal-error'
  }
}

export function buildCreationSettings(
  effort: ControlPlaneReasoningEffortV1 | undefined,
  fastMode: boolean | undefined,
): CordisXCreationSettings | undefined {
  if (fastMode !== undefined) {
    return {
      contract: 'cordisx.platform-creation-settings/v2',
      schemaVersion: 2,
      fastMode,
      ...(effort ? { reasoningEffort: effort } : {}),
    }
  }
  if (effort !== undefined) {
    return {
      contract: 'cordisx.platform-creation-settings/v1',
      schemaVersion: 1,
      reasoningEffort: effort,
    }
  }
  return undefined
}

export function projectSshWorkspaces(
  snapshot: SshWorkspacesSnapshot | undefined,
): readonly ControlPlaneSshWorkspaceSummaryV1[] {
  if (!snapshot) return []
  return snapshot.workspaces.map(ws => ({
    id: ws.id,
    label: ws.label,
    host: ws.host,
    port: ws.port,
    user: ws.user,
    cwd: ws.cwd,
    modelProvider: ws.modelProvider,
    state: ws.state === 'connected' ? 'ready' : 'unavailable',
    ...(ws.errorMessage ? { diagnostic: ws.errorMessage } : {}),
  }))
}

export function resolveWorkspaceBinding(
  providerId: string,
  cwd: string,
  sshWorkspaces: readonly ControlPlaneSshWorkspaceSummaryV1[],
): ControlPlaneWorkspaceBindingV1 {
  const ssh = sshWorkspaces.find(item => item.id === providerId)
  if (ssh) {
    return {
      kind: 'ssh',
      workspaceId: ssh.id,
      label: ssh.label,
      host: ssh.host,
      port: ssh.port,
      user: ssh.user,
      cwd: cwd || ssh.cwd,
    }
  }
  return { kind: 'local', cwd }
}

export function projectPlatformTaskSummary(
  summary: CordisXSessionSummary,
  sshWorkspaces: readonly ControlPlaneSshWorkspaceSummaryV1[],
  projection?: CordisXSessionProjection,
): ControlPlaneTaskSummaryV1 {
  const runtimeId = inferRuntimeId(summary.ref.providerId, summary.runtimeId)
  const activeTurn = projection
    ? [...projection.turns].reverse().find(turn => turn.state === 'in-progress')
    : undefined
  const hasUnknown = projection?.turns.some(turn => turn.state === 'unknown') === true
  const turnState = projection
    ? activeTurn
      ? 'in-progress'
      : hasUnknown
      ? 'unknown'
      : 'idle'
    : undefined
  const effort = isControlPlaneEffort(summary.reasoningEffort) ? summary.reasoningEffort : undefined
  return {
    taskId: formatTaskId(summary.ref.providerId, summary.ref.remoteSessionId),
    runtimeId,
    providerId: summary.ref.providerId,
    sessionId: summary.ref.remoteSessionId,
    modelId: summary.model.modelId,
    cwd: summary.cwd,
    workspace: resolveWorkspaceBinding(summary.ref.providerId, summary.cwd, sshWorkspaces),
    ...(summary.title ? { title: summary.title } : {}),
    state: summary.state,
    ...(turnState ? { turnState } : {}),
    ...(activeTurn ? { activeTurnId: activeTurn.id } : {}),
    ...(effort ? { reasoningEffort: effort } : {}),
    ...(typeof summary.fastMode === 'boolean' ? { fastMode: summary.fastMode } : {}),
    ...(summary.createdAt ? { createdAt: summary.createdAt } : {}),
    ...(summary.updatedAt ? { updatedAt: summary.updatedAt } : {}),
  }
}

export function projectPlatformTaskDetail(
  projection: CordisXSessionProjection,
  sshWorkspaces: readonly ControlPlaneSshWorkspaceSummaryV1[],
): ControlPlaneTaskDetailV1 {
  return {
    ...projectPlatformTaskSummary(projection, sshWorkspaces, projection),
    connectionState: projection.connectionState === 'resume-required' ? 'resume-required' : 'ready',
    turns: projection.turns.map(turn => ({
      id: turn.id,
      state: turn.state,
      items: turn.items.map(item => ({
        id: item.id,
        kind: item.kind,
        ...(item.text !== undefined ? { text: item.text } : {}),
      })),
    })),
  }
}

export class ControlPlaneTaskEventHub {
  private readonly taskListeners = new Map<string, Set<(event: ControlPlaneTaskEventEnvelopeV1) => void>>()
  private readonly globalListeners = new Set<(event: ControlPlaneTaskEventEnvelopeV1) => void>()
  private readonly taskSequences = new Map<string, number>()
  private closed = false

  nextSequence(taskId: string): number {
    const next = (this.taskSequences.get(taskId) ?? 0) + 1
    this.taskSequences.set(taskId, next)
    return next
  }

  publish(
    input: Omit<ControlPlaneTaskEventEnvelopeV1, 'contract' | 'schemaVersion' | 'eventId' | 'sequence' | 'observedAt'>,
  ): ControlPlaneTaskEventEnvelopeV1 {
    const event: ControlPlaneTaskEventEnvelopeV1 = {
      contract: 'cordisx.control-plane.task-event/v1',
      schemaVersion: 1,
      eventId: `cpevt_${randomUUID()}`,
      sequence: this.nextSequence(input.taskId),
      observedAt: new Date().toISOString(),
      ...input,
    }
    const listeners = this.taskListeners.get(input.taskId)
    if (listeners) {
      for (const listener of listeners) listener(event)
    }
    for (const listener of this.globalListeners) listener(event)
    return event
  }

  async subscribe(
    input: ControlPlaneTaskLookupV1 & { readonly afterSequence?: number },
    onEvent: (event: ControlPlaneTaskEventEnvelopeV1) => void,
    deps: {
      readonly aidenProviderId: string
      readonly pollIntervalMs: number
      readonly getTask: (lookup: ControlPlaneTaskLookupV1) => Promise<ControlPlaneResultV1<ControlPlaneTaskGetResultV1>>
    },
  ): Promise<ControlPlaneResultV1<{ readonly ok: true; close(): void }>> {
    const afterSeq = input.afterSequence ?? 0

    // Profile-wide stream when neither taskId nor sessionId is requested
    if (!input.taskId && !input.sessionId) {
      const emitGlobal = (event: ControlPlaneTaskEventEnvelopeV1) => {
        if (this.closed || event.sequence <= afterSeq) return
        if (input.runtimeId && event.runtimeId !== input.runtimeId) return
        if (input.providerId && event.providerId !== input.providerId) return
        onEvent(event)
      }
      this.globalListeners.add(emitGlobal)
      return {
        ok: true,
        close: () => {
          this.globalListeners.delete(emitGlobal)
        },
      }
    }

    const initial = await deps.getTask(input)
    if (!initial.ok) return initial

    const task = initial.task
    const emitIfAfter = (event: ControlPlaneTaskEventEnvelopeV1) => {
      if (!this.closed && event.sequence > afterSeq) onEvent(event)
    }

    const listeners = this.taskListeners.get(task.taskId) ?? new Set()
    listeners.add(emitIfAfter)
    this.taskListeners.set(task.taskId, listeners)

    emitIfAfter({
      contract: 'cordisx.control-plane.task-event/v1',
      schemaVersion: 1,
      eventId: `cpevt_${randomUUID()}`,
      sequence: this.nextSequence(task.taskId),
      observedAt: new Date().toISOString(),
      taskId: task.taskId,
      runtimeId: task.runtimeId,
      providerId: task.providerId,
      sessionId: task.sessionId,
      type: 'task.snapshot',
      task,
    })

    let lastFingerprint = JSON.stringify(task.turns)
    let lastTurnStates = new Map(task.turns.map(turn => [turn.id, turn.state]))
    let polling = false

    const timer = task.providerId === deps.aidenProviderId
      ? undefined
      : setInterval(() => {
        if (polling || this.closed) return
        polling = true
        void deps.getTask({ taskId: task.taskId }).then(latest => {
          if (!latest.ok || this.closed) return
          const encoded = JSON.stringify(latest.task.turns)
          if (encoded === lastFingerprint) return
          lastFingerprint = encoded
          for (const turn of latest.task.turns) {
            const priorState = lastTurnStates.get(turn.id)
            const assistantText = turn.items
              .filter(item => item.kind === 'assistant-message' && item.text)
              .map(item => item.text!)
              .join('\n\n')
            const base = {
              taskId: task.taskId,
              runtimeId: task.runtimeId,
              providerId: task.providerId,
              sessionId: task.sessionId,
              turnId: turn.id,
            }
            if (priorState === undefined && turn.state === 'in-progress') {
              this.publish({ ...base, type: 'turn.started' })
            } else if (priorState !== turn.state && turn.state === 'completed') {
              this.publish({ ...base, type: 'turn.completed', ...(assistantText ? { outputText: assistantText } : {}) })
            } else if (priorState !== turn.state && turn.state === 'interrupted') {
              this.publish({
                ...base,
                type: 'turn.interrupted',
                ...(assistantText ? { outputText: assistantText } : {}),
              })
            } else if (priorState !== turn.state && turn.state === 'failed') {
              this.publish({ ...base, type: 'turn.failed' })
            } else {
              this.publish({
                ...base,
                type: 'turn.updated',
                task: latest.task,
                ...(assistantText ? { outputText: assistantText } : {}),
              })
            }
          }
          lastTurnStates = new Map(latest.task.turns.map(turn => [turn.id, turn.state]))
        }).catch(() => undefined).finally(() => {
          polling = false
        })
      }, deps.pollIntervalMs)
    timer?.unref()

    const heartbeat = setInterval(() => {
      if (this.closed) return
      emitIfAfter({
        contract: 'cordisx.control-plane.task-event/v1',
        schemaVersion: 1,
        eventId: `cpevt_${randomUUID()}`,
        sequence: this.nextSequence(task.taskId),
        observedAt: new Date().toISOString(),
        taskId: task.taskId,
        runtimeId: task.runtimeId,
        providerId: task.providerId,
        sessionId: task.sessionId,
        type: 'heartbeat',
      })
    }, 15_000)
    heartbeat.unref()

    return {
      ok: true,
      close: () => {
        if (timer) clearInterval(timer)
        clearInterval(heartbeat)
        const set = this.taskListeners.get(task.taskId)
        set?.delete(emitIfAfter)
        if (set && set.size === 0) this.taskListeners.delete(task.taskId)
      },
    }
  }

  close(): void {
    this.closed = true
    this.taskListeners.clear()
    this.globalListeners.clear()
  }
}
