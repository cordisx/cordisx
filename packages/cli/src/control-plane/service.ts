import path from 'node:path'
import type { NativeModelProviderCatalogEntry } from '../launcher/native-model-provider-catalog.js'
import type { PluginManagementService } from '../management/service.js'
import type { CordisXPlatformSessionRef, CordisXSessionSummary } from '../platform-contracts.js'
import { ControlPlaneAidenRuntime } from './aiden-acp-runtime.js'
import {
  CONTROL_PLANE_APPROVAL_POLICIES,
  CONTROL_PLANE_EXECUTION_TIERS,
  controlPlaneError,
  type ControlPlanePluginsListResultV1,
  type ControlPlanePluginToggleRequestV1,
  type ControlPlanePluginToggleResultV1,
  type ControlPlaneProvidersListResultV1,
  type ControlPlaneProvidersSaveRequestV1,
  type ControlPlaneProvidersSaveResultV1,
  type ControlPlaneProvidersVerifyRequestV1,
  type ControlPlaneProvidersVerifyResultV1,
  type ControlPlaneResultV1,
  type ControlPlaneRuntimeIdV1,
  type ControlPlaneRuntimesListResultV1,
  type ControlPlaneSshWorkspaceSummaryV1,
  type ControlPlaneTaskCreateRequestV1,
  type ControlPlaneTaskCreateResultV1,
  type ControlPlaneTaskDetailV1,
  type ControlPlaneTaskEventEnvelopeV1,
  type ControlPlaneTaskGetResultV1,
  type ControlPlaneTaskInterruptRequestV1,
  type ControlPlaneTaskInterruptResultV1,
  type ControlPlaneTaskListRequestV1,
  type ControlPlaneTaskListResultV1,
  type ControlPlaneTaskLookupV1,
  type ControlPlaneTaskResumeRequestV1,
  type ControlPlaneTaskResumeResultV1,
  type ControlPlaneTaskSendRequestV1,
  type ControlPlaneTaskSendResultV1,
  type ControlPlaneTaskSteerRequestV1,
  type ControlPlaneTaskSteerResultV1,
  type ControlPlaneTaskSummaryV1,
  formatTaskId,
  isControlPlaneEffort,
  isControlPlaneRuntimeId,
  runtimeDisplayLabel,
} from './contracts.js'
import { ControlPlaneOperationLedger } from './operation-ledger.js'
import {
  buildCreationSettings,
  type ControlPlanePlatformSource,
  ControlPlaneTaskEventHub,
  inferRuntimeId,
  listControlPlaneRuntimes,
  mapPlatformErrorCode,
  projectPlatformTaskDetail,
  projectPlatformTaskSummary,
  projectSshWorkspaces,
  resolveControlPlaneTaskReference,
} from './service-projections.js'
import {
  listControlPlanePlugins,
  listControlPlaneProviders,
  saveControlPlaneProviders,
  toggleControlPlanePlugin,
  verifyControlPlaneProviders,
} from './service-resources.js'

export type { ControlPlanePlatformSource } from './service-projections.js'

export interface ControlPlaneServiceOptions {
  readonly stateDirectory: string
  readonly configPath: string
  readonly defaultCwd?: string
  readonly environment?: NodeJS.ProcessEnv
  readonly platform?: () => ControlPlanePlatformSource | undefined
  readonly aidenRuntime?: ControlPlaneAidenRuntime
  readonly selfModelApiPorts?: () => readonly number[]
  readonly managedCatalog?: () => Promise<readonly NativeModelProviderCatalogEntry[]>
  readonly pluginManagement?: () => PluginManagementService | undefined
  readonly eventPollIntervalMs?: number
}

function isSessionSummary(value: CordisXPlatformSessionRef | CordisXSessionSummary): value is CordisXSessionSummary {
  return 'ref' in value
}

export class ControlPlaneService {
  private readonly ledger: ControlPlaneOperationLedger
  private readonly aiden: ControlPlaneAidenRuntime
  private readonly environment: NodeJS.ProcessEnv
  private readonly defaultCwd: string
  private readonly eventHub = new ControlPlaneTaskEventHub()
  private readonly unsubscribeAiden: () => void
  private closed = false

  constructor(private readonly options: ControlPlaneServiceOptions) {
    this.environment = options.environment ?? process.env
    this.defaultCwd = options.defaultCwd ?? process.cwd()
    this.ledger = new ControlPlaneOperationLedger(
      path.join(options.stateDirectory, 'control-plane-operations.json'),
    )
    this.aiden = options.aidenRuntime ?? new ControlPlaneAidenRuntime({
      stateDirectory: options.stateDirectory,
      environment: this.environment,
      defaultCwd: this.defaultCwd,
    })
    this.unsubscribeAiden = this.aiden.subscribe(notice => {
      const taskId = formatTaskId(this.aiden.providerId, notice.sessionId)
      this.eventHub.publish({
        taskId,
        runtimeId: 'aiden',
        providerId: this.aiden.providerId,
        sessionId: notice.sessionId,
        type: notice.type,
        ...(notice.turnId ? { turnId: notice.turnId } : {}),
        ...(notice.outputText !== undefined ? { outputText: notice.outputText } : {}),
        ...(notice.errorMessage
          ? { failure: { code: 'internal-error', message: notice.errorMessage, retryable: false } }
          : {}),
      })
    })
  }

  private sshSummaries(): readonly ControlPlaneSshWorkspaceSummaryV1[] {
    return projectSshWorkspaces(this.options.platform?.()?.sshWorkspaceStatuses?.())
  }

  private projectTaskSummary(summary: CordisXSessionSummary): ControlPlaneTaskSummaryV1 {
    return projectPlatformTaskSummary(summary, this.sshSummaries())
  }

  private projectTaskDetail(
    projection: Parameters<typeof projectPlatformTaskDetail>[0],
  ): ControlPlaneTaskDetailV1 {
    return projectPlatformTaskDetail(projection, this.sshSummaries())
  }

  async listRuntimes(): Promise<ControlPlaneResultV1<ControlPlaneRuntimesListResultV1>> {
    return await listControlPlaneRuntimes({
      platform: this.options.platform?.(),
      aiden: this.aiden,
      sshWorkspaces: this.sshSummaries(),
    })
  }

  private async resolveTaskReference(lookup: ControlPlaneTaskLookupV1) {
    return await resolveControlPlaneTaskReference(lookup, {
      platform: this.options.platform?.(),
      aiden: this.aiden,
      listRuntimes: () => this.listRuntimes(),
    })
  }

  async listTasks(
    input: ControlPlaneTaskListRequestV1 = {},
  ): Promise<ControlPlaneResultV1<ControlPlaneTaskListResultV1>> {
    if (input.runtimeId !== undefined && !isControlPlaneRuntimeId(input.runtimeId)) {
      return controlPlaneError('invalid-request', `Unsupported runtimeId: ${String(input.runtimeId)}`)
    }
    if (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 500)) {
      return controlPlaneError('invalid-request', 'limit must be an integer between 1 and 500')
    }
    const limit = input.limit ?? 100
    const tasks: ControlPlaneTaskSummaryV1[] = []
    let nextCursor: string | undefined

    const includeAiden = (!input.runtimeId || input.runtimeId === 'aiden')
      && (!input.providerIds?.length || input.providerIds.includes(this.aiden.providerId))
    if (includeAiden && !input.cursor) {
      const aidenTasks = await this.aiden.listTasks({
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...(input.searchTerm ? { searchTerm: input.searchTerm } : {}),
      })
      tasks.push(...aidenTasks)
    }

    const platform = this.options.platform?.()
    const shouldQueryPlatform = platform !== undefined
      && (input.providerIds === undefined || input.providerIds.length > 0)

    if (shouldQueryPlatform && platform) {
      const page = await platform.listTasks({
        ...(input.providerIds?.length ? { providerIds: input.providerIds } : {}),
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...(input.searchTerm ? { searchTerm: input.searchTerm } : {}),
        ...(input.cursor ? { cursor: input.cursor } : {}),
        limit,
      })
      if (!page.ok) {
        if (tasks.length === 0) {
          return controlPlaneError(mapPlatformErrorCode(page.error), page.error.message, {
            retryable: page.error.retryable === true,
          })
        }
      } else {
        const seenTaskIds = new Set(tasks.map(t => t.taskId))
        const mapped = page.value.sessions
          .map(item => this.projectTaskSummary(item))
          .filter(item => (!input.runtimeId || item.runtimeId === input.runtimeId) && !seenTaskIds.has(item.taskId))
        tasks.push(...mapped)
        nextCursor = page.value.nextCursor
      }
    }

    tasks.sort((left, right) =>
      (right.updatedAt ?? '').localeCompare(left.updatedAt ?? '')
      || left.taskId.localeCompare(right.taskId)
    )

    return {
      contract: 'cordisx.control-plane.tasks-list/v1',
      schemaVersion: 1,
      ok: true,
      tasks: tasks.slice(0, limit),
      ...(nextCursor ? { nextCursor } : {}),
    }
  }

  async getTask(lookup: ControlPlaneTaskLookupV1): Promise<ControlPlaneResultV1<ControlPlaneTaskGetResultV1>> {
    const resolved = await this.resolveTaskReference(lookup)
    if (!resolved.ok) return resolved

    if (resolved.providerId === this.aiden.providerId) {
      const detail = await this.aiden.readTask(resolved.sessionId)
      if (detail) {
        return {
          contract: 'cordisx.control-plane.task-detail/v1',
          schemaVersion: 1,
          ok: true,
          task: detail,
        }
      }
      if (!this.options.platform?.()) {
        return controlPlaneError('task-not-found', `Task "${resolved.sessionId}" was not found`)
      }
    }

    const platform = this.options.platform?.()
    if (!platform) return controlPlaneError('runtime-unavailable', 'Platform task adapter is unavailable')
    const read = await platform.readTask({
      session: { providerId: resolved.providerId, remoteSessionId: resolved.sessionId },
    })
    if (!read.ok) {
      return controlPlaneError(mapPlatformErrorCode(read.error), read.error.message, {
        retryable: read.error.retryable === true,
      })
    }
    return {
      contract: 'cordisx.control-plane.task-detail/v1',
      schemaVersion: 1,
      ok: true,
      task: this.projectTaskDetail(read.value),
    }
  }

  async createTask(
    input: ControlPlaneTaskCreateRequestV1,
  ): Promise<ControlPlaneResultV1<ControlPlaneTaskCreateResultV1>> {
    if (!input || typeof input !== 'object') {
      return controlPlaneError('invalid-request', 'Task creation body is required')
    }
    const { operationId, ...payload } = input
    return await this.ledger.run({
      operation: 'tasks.create',
      operationId,
      requireOperationId: true,
      payload,
      execute: async markDispatched => {
        if (input.runtimeId !== undefined && !isControlPlaneRuntimeId(input.runtimeId)) {
          return controlPlaneError('invalid-request', `Unsupported runtimeId: ${String(input.runtimeId)}`)
        }
        if (input.effort !== undefined && !isControlPlaneEffort(input.effort)) {
          return controlPlaneError('invalid-request', `Unsupported reasoning effort: ${String(input.effort)}`)
        }
        if (input.prompt !== undefined && (!input.prompt.trim() || input.prompt.includes('\0'))) {
          return controlPlaneError('invalid-request', 'prompt must be non-empty text without NUL bytes')
        }
        const execTier = input.executionPolicy?.executionTier
        const approvalPol = input.executionPolicy?.approvalPolicy
        if (execTier !== undefined && !(CONTROL_PLANE_EXECUTION_TIERS as readonly string[]).includes(execTier)) {
          return controlPlaneError('invalid-request', `Unsupported executionTier: ${String(execTier)}`)
        }
        if (
          approvalPol !== undefined && !(CONTROL_PLANE_APPROVAL_POLICIES as readonly string[]).includes(approvalPol)
        ) {
          return controlPlaneError('invalid-request', `Unsupported approvalPolicy: ${String(approvalPol)}`)
        }

        if (input.sshWorkspaceId !== undefined) {
          const requestedRuntime = input.runtimeId ?? 'codex'
          if (requestedRuntime !== 'codex') {
            return controlPlaneError(
              'unsupported-operation',
              `Paired SSH workspaces currently support Codex runtime (requested ${requestedRuntime})`,
            )
          }
          const ssh = this.sshSummaries().find(ws => ws.id === input.sshWorkspaceId)
          if (!ssh) {
            return controlPlaneError(
              'workspace-unavailable',
              `Paired SSH workspace "${input.sshWorkspaceId}" was not found`,
            )
          }
          if (ssh.state !== 'ready') {
            return controlPlaneError(
              'workspace-unavailable',
              ssh.diagnostic ?? `Paired SSH workspace "${input.sshWorkspaceId}" is currently unreachable`,
            )
          }
        }

        const catalog = await this.listRuntimes()
        if (!catalog.ok) return catalog

        const requestedRuntime: ControlPlaneRuntimeIdV1 = input.runtimeId
          ?? (input.providerId ? inferRuntimeId(input.providerId) : 'codex')

        if (requestedRuntime === 'aiden' && !input.providerId?.startsWith('mesh:')) {
          const cwd = input.cwd ?? this.defaultCwd
          if (!path.isAbsolute(cwd)) {
            return controlPlaneError('invalid-request', 'cwd must be an absolute directory path')
          }
          markDispatched()
          const created = await this.aiden.createTask({
            ...(input.modelId ? { modelId: input.modelId } : {}),
            cwd,
            ...(input.effort ? { effort: input.effort } : {}),
            ...(input.title ? { title: input.title } : {}),
            ...(input.executionPolicy ? { executionPolicy: input.executionPolicy } : {}),
            ...(input.developerInstructions ? { developerInstructions: input.developerInstructions } : {}),
          })
          if (!created.ok) return created
          if (!input.prompt) {
            return {
              contract: 'cordisx.control-plane.task-create/v1',
              schemaVersion: 1,
              ok: true,
              operationId,
              status: 'created',
              task: created.summary,
            }
          }
          const sent = await this.aiden.sendTurn({
            sessionId: created.summary.sessionId,
            message: input.prompt,
          })
          if (!sent.ok) {
            return {
              contract: 'cordisx.control-plane.task-create/v1',
              schemaVersion: 1,
              ok: true,
              operationId,
              status: 'created-initial-turn-failed',
              task: created.summary,
              initialTurnError: sent.error,
            }
          }
          return {
            contract: 'cordisx.control-plane.task-create/v1',
            schemaVersion: 1,
            ok: true,
            operationId,
            status: 'created',
            task: sent.summary,
            turnId: sent.turnId,
          }
        }

        const platform = this.options.platform?.()
        if (!platform) return controlPlaneError('runtime-unavailable', 'Platform task adapter is unavailable')

        const candidates = catalog.targets.filter(target => {
          if (target.runtimeId !== requestedRuntime) return false
          if (input.sshWorkspaceId !== undefined) {
            return target.providerId === input.sshWorkspaceId
          }
          if (target.workspace?.kind === 'ssh' && input.providerId !== target.providerId) {
            return false
          }
          if (target.providerId.startsWith('mesh:') && input.providerId !== target.providerId) {
            return false
          }
          if (input.providerId && target.providerId !== input.providerId && target.serviceId !== input.providerId) {
            return false
          }
          if (input.serviceId && target.serviceId !== input.serviceId) {
            return false
          }
          return true
        })

        if (candidates.length === 0) {
          if (input.providerId || input.serviceId) {
            return controlPlaneError(
              'provider-unavailable',
              `No active ${runtimeDisplayLabel(requestedRuntime)} target matched provider "${
                input.providerId ?? input.serviceId
              }"`,
            )
          }
          return controlPlaneError(
            'runtime-unavailable',
            `Runtime "${requestedRuntime}" has no active model targets`,
          )
        }

        const selectedTarget = input.modelId
          ? candidates.find(target => target.model.modelId === input.modelId)
          : candidates.find(target => target.model.isDefault) ?? candidates[0]

        if (!selectedTarget) {
          return controlPlaneError(
            'model-unavailable',
            `Model "${input.modelId}" is not available for ${runtimeDisplayLabel(requestedRuntime)}`,
          )
        }

        if (
          input.effort
          && selectedTarget.model.reasoningEfforts
          && selectedTarget.model.reasoningEfforts.length > 0
          && !selectedTarget.model.reasoningEfforts.includes(input.effort)
        ) {
          return controlPlaneError(
            'invalid-request',
            `Model "${selectedTarget.model.modelId}" does not advertise reasoning effort "${input.effort}"`,
          )
        }

        const cwd = input.cwd
          ?? (selectedTarget.workspace?.kind === 'ssh' ? selectedTarget.workspace.cwd : this.defaultCwd)
        if (!cwd.startsWith('/') && !path.isAbsolute(cwd)) {
          return controlPlaneError('invalid-request', 'cwd must be an absolute path')
        }

        const settings = buildCreationSettings(input.effort, input.fastMode)
        markDispatched()
        const created = await platform.createTask({
          model: { providerId: selectedTarget.providerId, modelId: selectedTarget.model.modelId },
          cwd,
          ...(settings ? { settings } : {}),
          ...(execTier ? { executionTier: execTier } : {}),
          ...(approvalPol ? { approvalPolicy: approvalPol } : {}),
          ...(input.developerInstructions ? { developerInstructions: input.developerInstructions } : {}),
        })
        if (!created.ok) {
          return controlPlaneError(mapPlatformErrorCode(created.error), created.error.message, {
            retryable: created.error.retryable === true,
            operationId,
          })
        }

        let summary = created.value
        if (input.title && requestedRuntime === 'codex') {
          const renamed = await platform.controlTask({
            action: 'rename-v1',
            session: summary.ref,
            title: input.title,
          })
          if (renamed.ok && 'session' in renamed.value && isSessionSummary(renamed.value.session)) {
            summary = renamed.value.session
          }
        }

        const taskSummary = this.projectTaskSummary(summary)
        if (!input.prompt) {
          return {
            contract: 'cordisx.control-plane.task-create/v1',
            schemaVersion: 1,
            ok: true,
            operationId,
            status: 'created',
            task: taskSummary,
          }
        }

        const isAcpProvider = requestedRuntime !== 'codex'
        const turnResult = await platform.submitTurn({
          session: summary.ref,
          message: input.prompt,
          ...(isAcpProvider ? {} : { operationId }),
        })
        if (!turnResult.ok) {
          return {
            contract: 'cordisx.control-plane.task-create/v1',
            schemaVersion: 1,
            ok: true,
            operationId,
            status: 'created-initial-turn-failed',
            task: taskSummary,
            initialTurnError: {
              code: mapPlatformErrorCode(turnResult.error),
              message: turnResult.error.message,
              retryable: turnResult.error.retryable === true,
            },
          }
        }

        this.eventHub.publish({
          taskId: taskSummary.taskId,
          runtimeId: taskSummary.runtimeId,
          providerId: taskSummary.providerId,
          sessionId: taskSummary.sessionId,
          type: 'turn.started',
          turnId: turnResult.value.turnId,
        })

        return {
          contract: 'cordisx.control-plane.task-create/v1',
          schemaVersion: 1,
          ok: true,
          operationId,
          status: 'created',
          task: {
            ...taskSummary,
            turnState: 'in-progress',
            activeTurnId: turnResult.value.turnId,
          },
          turnId: turnResult.value.turnId,
        }
      },
    })
  }

  async sendTask(input: ControlPlaneTaskSendRequestV1): Promise<ControlPlaneResultV1<ControlPlaneTaskSendResultV1>> {
    if (!input || typeof input !== 'object') {
      return controlPlaneError('invalid-request', 'Task send body is required')
    }
    const { operationId, ...payload } = input
    return await this.ledger.run({
      operation: 'tasks.send',
      operationId,
      requireOperationId: true,
      payload,
      execute: async markDispatched => {
        if (typeof input.message !== 'string' || !input.message.trim() || input.message.includes('\0')) {
          return controlPlaneError('invalid-request', 'message must be non-empty text without NUL bytes')
        }
        const resolved = await this.resolveTaskReference(input)
        if (!resolved.ok) return resolved

        if (resolved.providerId === this.aiden.providerId) {
          const current = await this.aiden.readTask(resolved.sessionId)
          if (!current) return controlPlaneError('task-not-found', `Task "${resolved.sessionId}" was not found`)
          if (current.turnState === 'in-progress') {
            return controlPlaneError('task-busy', 'Task has an active turn; interrupt it before sending a new turn')
          }
          markDispatched()
          const sent = await this.aiden.sendTurn({
            sessionId: resolved.sessionId,
            message: input.message,
          })
          if (!sent.ok) return sent
          return {
            contract: 'cordisx.control-plane.task-send/v1',
            schemaVersion: 1,
            ok: true,
            operationId,
            status: 'accepted',
            taskId: sent.summary.taskId,
            runtimeId: 'aiden',
            providerId: this.aiden.providerId,
            sessionId: resolved.sessionId,
            turnId: sent.turnId,
          }
        }

        const platform = this.options.platform?.()
        if (!platform) return controlPlaneError('runtime-unavailable', 'Platform task adapter is unavailable')
        const session: CordisXPlatformSessionRef = {
          providerId: resolved.providerId,
          remoteSessionId: resolved.sessionId,
        }
        const read = await platform.readTask({ session })
        if (!read.ok) {
          return controlPlaneError(mapPlatformErrorCode(read.error), read.error.message, {
            retryable: read.error.retryable === true,
          })
        }
        if (read.value.turns.some(turn => turn.state === 'in-progress')) {
          return controlPlaneError(
            'task-busy',
            resolved.runtimeId === 'codex'
              ? 'Task has an active turn; use tasks.steer to steer the active turn or tasks.interrupt first'
              : 'Task has an active turn; interrupt or wait for completion before sending a new turn',
          )
        }

        if (read.value.connectionState === 'resume-required') {
          const resumed = await platform.controlTask({ action: 'continue', session })
          if (!resumed.ok) {
            return controlPlaneError(mapPlatformErrorCode(resumed.error), resumed.error.message, {
              retryable: resumed.error.retryable === true,
            })
          }
        }

        const isAcpProvider = resolved.runtimeId !== 'codex'
        markDispatched()
        let submitted = await platform.submitTurn({
          session,
          message: input.message,
          ...(isAcpProvider ? {} : { operationId }),
        })
        if (
          !submitted.ok && !isAcpProvider && read.value.connectionState !== 'resume-required'
          && submitted.error.code === 'task-not-found'
        ) {
          // A deterministic pre-dispatch `task-not-found` proves the turn was
          // not dispatched because the thread is unloaded in the live runtime.
          const resumed = await platform.controlTask({ action: 'continue', session })
          if (!resumed.ok) {
            return controlPlaneError(mapPlatformErrorCode(resumed.error), resumed.error.message, {
              retryable: resumed.error.retryable === true,
              operationId,
            })
          }
          submitted = await platform.submitTurn({
            session,
            message: input.message,
            ...(isAcpProvider ? {} : { operationId }),
          })
        }
        if (!submitted.ok) {
          return controlPlaneError(mapPlatformErrorCode(submitted.error), submitted.error.message, {
            retryable: submitted.error.retryable === true,
            operationId,
          })
        }

        const taskId = formatTaskId(resolved.providerId, resolved.sessionId)
        this.eventHub.publish({
          taskId,
          runtimeId: resolved.runtimeId,
          providerId: resolved.providerId,
          sessionId: resolved.sessionId,
          type: 'turn.started',
          turnId: submitted.value.turnId,
        })

        return {
          contract: 'cordisx.control-plane.task-send/v1',
          schemaVersion: 1,
          ok: true,
          operationId,
          status: 'accepted',
          taskId,
          runtimeId: resolved.runtimeId,
          providerId: resolved.providerId,
          sessionId: resolved.sessionId,
          turnId: submitted.value.turnId,
        }
      },
    })
  }

  async steerTask(input: ControlPlaneTaskSteerRequestV1): Promise<ControlPlaneResultV1<ControlPlaneTaskSteerResultV1>> {
    if (!input || typeof input !== 'object') {
      return controlPlaneError('invalid-request', 'Task steer body is required')
    }
    const { operationId, ...payload } = input
    return await this.ledger.run({
      operation: 'tasks.steer',
      operationId,
      requireOperationId: true,
      payload,
      execute: async markDispatched => {
        if (typeof input.message !== 'string' || !input.message.trim() || input.message.includes('\0')) {
          return controlPlaneError('invalid-request', 'message must be non-empty text without NUL bytes')
        }
        if (input.turnId !== undefined && (!input.turnId.trim() || input.turnId.includes('\0'))) {
          return controlPlaneError('invalid-request', 'turnId must be non-empty when provided')
        }
        const resolved = await this.resolveTaskReference(input)
        if (!resolved.ok) return resolved
        if (resolved.runtimeId !== 'codex') {
          return controlPlaneError(
            'unsupported-operation',
            `Runtime "${resolved.runtimeId}" does not support mid-turn steering; use tasks.interrupt then tasks.send`,
          )
        }

        const platform = this.options.platform?.()
        if (!platform) return controlPlaneError('runtime-unavailable', 'Platform task adapter is unavailable')
        const session: CordisXPlatformSessionRef = {
          providerId: resolved.providerId,
          remoteSessionId: resolved.sessionId,
        }
        const read = await platform.readTask({ session })
        if (!read.ok) {
          return controlPlaneError(mapPlatformErrorCode(read.error), read.error.message, {
            retryable: read.error.retryable === true,
          })
        }

        const activeTurn = [...read.value.turns].reverse().find(turn => turn.state === 'in-progress')
        if (!activeTurn) {
          if (input.turnId && read.value.turns.some(turn => turn.id === input.turnId)) {
            return controlPlaneError('turn-changed', `Turn "${input.turnId}" is no longer active`)
          }
          return controlPlaneError('turn-not-active', 'Task is currently idle; no active turn to steer')
        }
        if (input.turnId && activeTurn.id !== input.turnId) {
          return controlPlaneError(
            'turn-changed',
            `Expected active turn "${input.turnId}", found "${activeTurn.id}"`,
          )
        }
        if (read.value.connectionState === 'resume-required') {
          return controlPlaneError(
            'task-busy',
            'Task is not loaded in the headless runtime and may currently be active in another Codex instance (such as Codex Desktop); steer from that instance or wait for it to finish.',
            { retryable: true },
          )
        }

        const exactTurnId = input.turnId ?? activeTurn.id
        markDispatched()
        const steered = await platform.controlTurn({
          action: 'steer',
          session,
          turnId: exactTurnId,
          message: input.message,
        })
        if (!steered.ok) {
          const code = steered.error.code === 'turn-not-found'
            ? 'turn-changed'
            : mapPlatformErrorCode(steered.error)
          return controlPlaneError(code, steered.error.message, {
            retryable: false,
            operationId,
          })
        }

        const taskId = formatTaskId(resolved.providerId, resolved.sessionId)
        this.eventHub.publish({
          taskId,
          runtimeId: resolved.runtimeId,
          providerId: resolved.providerId,
          sessionId: resolved.sessionId,
          type: 'turn.updated',
          turnId: exactTurnId,
        })

        return {
          contract: 'cordisx.control-plane.task-steer/v1',
          schemaVersion: 1,
          ok: true,
          operationId,
          status: 'accepted',
          taskId,
          runtimeId: resolved.runtimeId,
          providerId: resolved.providerId,
          sessionId: resolved.sessionId,
          turnId: exactTurnId,
        }
      },
    })
  }

  async interruptTask(
    input: ControlPlaneTaskInterruptRequestV1,
  ): Promise<ControlPlaneResultV1<ControlPlaneTaskInterruptResultV1>> {
    if (!input || typeof input !== 'object') {
      return controlPlaneError('invalid-request', 'Task interrupt body is required')
    }
    const { operationId, ...payload } = input
    return await this.ledger.run({
      operation: 'tasks.interrupt',
      operationId,
      requireOperationId: false,
      payload,
      execute: async markDispatched => {
        const resolved = await this.resolveTaskReference(input)
        if (!resolved.ok) return resolved
        const taskId = formatTaskId(resolved.providerId, resolved.sessionId)

        if (resolved.providerId === this.aiden.providerId) {
          markDispatched()
          const interrupted = await this.aiden.interruptTurn({
            sessionId: resolved.sessionId,
            ...(input.turnId ? { turnId: input.turnId } : {}),
          })
          if (!interrupted.ok) return interrupted
          return {
            contract: 'cordisx.control-plane.task-interrupt/v1',
            schemaVersion: 1,
            ok: true,
            ...(operationId ? { operationId } : {}),
            status: 'interrupted',
            taskId,
            runtimeId: 'aiden',
            providerId: this.aiden.providerId,
            sessionId: resolved.sessionId,
            turnId: interrupted.turnId,
          }
        }

        const platform = this.options.platform?.()
        if (!platform) return controlPlaneError('runtime-unavailable', 'Platform task adapter is unavailable')
        const session: CordisXPlatformSessionRef = {
          providerId: resolved.providerId,
          remoteSessionId: resolved.sessionId,
        }
        const read = await platform.readTask({ session })
        if (!read.ok) {
          return controlPlaneError(mapPlatformErrorCode(read.error), read.error.message, {
            retryable: read.error.retryable === true,
          })
        }
        const activeTurn = [...read.value.turns].reverse().find(turn => turn.state === 'in-progress')
        if (!activeTurn) {
          if (input.turnId && read.value.turns.some(turn => turn.id === input.turnId)) {
            return controlPlaneError('turn-changed', `Turn "${input.turnId}" is no longer active`)
          }
          return controlPlaneError('turn-not-active', 'Task has no active turn to interrupt')
        }
        if (input.turnId && activeTurn.id !== input.turnId) {
          return controlPlaneError(
            'turn-changed',
            `Expected active turn "${input.turnId}", found "${activeTurn.id}"`,
          )
        }
        if (resolved.runtimeId === 'codex' && read.value.connectionState === 'resume-required') {
          return controlPlaneError(
            'task-busy',
            'Task is not loaded in the headless runtime and may currently be active in another Codex instance (such as Codex Desktop); interrupt from that instance or wait for it to finish.',
            { retryable: true },
          )
        }

        const exactTurnId = input.turnId ?? activeTurn.id
        markDispatched()
        const outcome = await platform.controlTurn({
          action: 'interrupt',
          session,
          turnId: exactTurnId,
        })
        if (!outcome.ok) {
          return controlPlaneError(mapPlatformErrorCode(outcome.error), outcome.error.message, {
            retryable: false,
            ...(operationId ? { operationId } : {}),
          })
        }

        this.eventHub.publish({
          taskId,
          runtimeId: resolved.runtimeId,
          providerId: resolved.providerId,
          sessionId: resolved.sessionId,
          type: 'turn.interrupted',
          turnId: exactTurnId,
        })

        return {
          contract: 'cordisx.control-plane.task-interrupt/v1',
          schemaVersion: 1,
          ok: true,
          ...(operationId ? { operationId } : {}),
          status: 'interrupted',
          taskId,
          runtimeId: resolved.runtimeId,
          providerId: resolved.providerId,
          sessionId: resolved.sessionId,
          turnId: exactTurnId,
        }
      },
    })
  }

  async resumeTask(
    input: ControlPlaneTaskResumeRequestV1,
  ): Promise<ControlPlaneResultV1<ControlPlaneTaskResumeResultV1>> {
    if (!input || typeof input !== 'object') {
      return controlPlaneError('invalid-request', 'Task resume body is required')
    }
    const { operationId, ...payload } = input
    return await this.ledger.run({
      operation: 'tasks.resume',
      operationId,
      requireOperationId: false,
      payload,
      execute: async markDispatched => {
        const resolved = await this.resolveTaskReference(input)
        if (!resolved.ok) return resolved

        if (resolved.providerId === this.aiden.providerId) {
          markDispatched()
          const resumed = await this.aiden.resumeTask(resolved.sessionId)
          if (!resumed.ok) return resumed
          return {
            contract: 'cordisx.control-plane.task-resume/v1',
            schemaVersion: 1,
            ok: true,
            ...(operationId ? { operationId } : {}),
            status: 'resumed',
            task: resumed.summary,
          }
        }

        const platform = this.options.platform?.()
        if (!platform) return controlPlaneError('runtime-unavailable', 'Platform task adapter is unavailable')
        const session: CordisXPlatformSessionRef = {
          providerId: resolved.providerId,
          remoteSessionId: resolved.sessionId,
        }
        const resumed = await platform.controlTask({ action: 'continue', session })
        if (!resumed.ok) {
          if (resumed.error.code === 'adapter-failure') markDispatched()
          return controlPlaneError(mapPlatformErrorCode(resumed.error), resumed.error.message, {
            retryable: resumed.error.retryable === true,
            ...(operationId ? { operationId } : {}),
          })
        }
        markDispatched()
        let summary = 'session' in resumed.value && isSessionSummary(resumed.value.session)
          ? resumed.value.session
          : undefined
        if (!summary) {
          const read = await platform.readTask({ session })
          if (read.ok) summary = read.value
        }
        if (!summary) {
          return controlPlaneError('internal-error', 'Resume response did not include session summary')
        }
        return {
          contract: 'cordisx.control-plane.task-resume/v1',
          schemaVersion: 1,
          ok: true,
          ...(operationId ? { operationId } : {}),
          status: 'resumed',
          task: this.projectTaskSummary(summary),
        }
      },
    })
  }

  async subscribeTaskEvents(
    input: ControlPlaneTaskLookupV1 & { readonly afterSequence?: number },
    onEvent: (event: ControlPlaneTaskEventEnvelopeV1) => void,
  ): Promise<ControlPlaneResultV1<{ readonly ok: true; close(): void }>> {
    return await this.eventHub.subscribe(input, onEvent, {
      aidenProviderId: this.aiden.providerId,
      pollIntervalMs: this.options.eventPollIntervalMs ?? 500,
      getTask: lookup => this.getTask(lookup),
    })
  }

  private resourceOptions() {
    return {
      configPath: this.options.configPath,
      environment: this.environment,
      ...(this.options.selfModelApiPorts ? { selfModelApiPorts: this.options.selfModelApiPorts } : {}),
      ...(this.options.managedCatalog ? { managedCatalog: this.options.managedCatalog } : {}),
      ...(this.options.pluginManagement ? { pluginManagement: this.options.pluginManagement } : {}),
      ledger: this.ledger,
    }
  }

  async listProviders(): Promise<ControlPlaneResultV1<ControlPlaneProvidersListResultV1>> {
    return await listControlPlaneProviders(this.resourceOptions())
  }

  async saveProviders(
    input: ControlPlaneProvidersSaveRequestV1,
  ): Promise<ControlPlaneResultV1<ControlPlaneProvidersSaveResultV1>> {
    return await saveControlPlaneProviders(this.resourceOptions(), input)
  }

  async verifyProviders(
    input?: ControlPlaneProvidersVerifyRequestV1,
  ): Promise<ControlPlaneResultV1<ControlPlaneProvidersVerifyResultV1>> {
    return await verifyControlPlaneProviders(this.resourceOptions(), input)
  }

  async listPlugins(): Promise<ControlPlaneResultV1<ControlPlanePluginsListResultV1>> {
    return await listControlPlanePlugins(this.resourceOptions())
  }

  async enablePlugin(
    input: ControlPlanePluginToggleRequestV1,
  ): Promise<ControlPlaneResultV1<ControlPlanePluginToggleResultV1>> {
    return await toggleControlPlanePlugin(this.resourceOptions(), 'enable', input)
  }

  async disablePlugin(
    input: ControlPlanePluginToggleRequestV1,
  ): Promise<ControlPlaneResultV1<ControlPlanePluginToggleResultV1>> {
    return await toggleControlPlanePlugin(this.resourceOptions(), 'disable', input)
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.unsubscribeAiden()
    this.eventHub.close()
    await Promise.all([
      this.aiden.close(),
      this.ledger.flush(),
    ])
  }
}
