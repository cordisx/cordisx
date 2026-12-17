import { catchupChannelInputs, storeChannelInput } from './channel-conversation-input.js'
import { recordChannelDispatchFailure } from './channel-dispatch-diagnostic.js'
import { channelConsumerReplies } from './channel-command-reply.js'
import { channelExternalTaskAuthority, channelExternalTaskView } from './channel-external-platform.js'
import { channelUserMemoryComposition } from './channel-user-memory-context.js'
import { channelUserMemoryDispatch } from './channel-user-memory-dispatch.js'
import { channelDispatchAllowed } from './channel-group-access.js'
import { channelTaskPolicyChange } from './channel-task-policy-change.js'
import { channelFailureNotice } from './channel-failure-notice.js'
import { channelFailureNoticeConfigOperation } from './channel-failure-notice-config.js'
import { channelModelPriorityOperation } from './channel-model-priority.js'
import {
  channelCreationSelectionFailure,
  channelPriorityFenceCurrent,
  selectChannelCreationModel,
} from './channel-model-priority-dispatch.js'
import { channelPermissionOperation } from './channel-permission-cli.js'
import { channelBindingLabels } from './channel-binding-labels.js'
import { ChannelQuestions } from './channel-questions.js'
import { createChannelMemory } from './channel-memory-composition.js'
import { createChannelFeedback } from './channel-feedback-composition.js'
import { channelLifecycleCardAction } from './channel-card-actions.js'
import { eventThread, identity, sameConversation } from './channel-conversation-refs.js'
import type { ChannelEventRef, ChannelUserInput } from '@cordisx/channel-runtime'
import { type ChannelConversationConsumerInput, isThread } from './channel-conversation-consumer-contract.js'
export type { ChannelConversationConsumerInput } from './channel-conversation-consumer-contract.js'
import type { ChannelNativeSessions } from './channel-native-sessions.js'
import { type ChannelCommandAddressing, ChannelCommandUsers } from './channel-command-users.js'
import { ChannelSessionCommands } from './channel-session-commands.js'
import { channelCommandHelp } from '../channel-command-registry.js'
import { CHANNEL_MODEL_COMMANDS } from './channel-model-commands.js'
import { ChannelNativeApprovals } from './channel-native-approvals.js'
import { channelExecutionDispatch } from './channel-execution-dispatch.js'
import { ChannelCreationDefaults } from './channel-creation-defaults.js'
import { channelMessageContext } from './channel-message-context.js'
import { ChannelAgentAccess } from './channel-agent-access.js'
import {
  channelJobBlocks,
  reconcileChannelJob,
  steerChannelGoalQueued,
  steerChannelQueued,
} from './channel-conversation-steer.js'
import { selectChannelReplyMode } from './channel-reply-selection.js'
import {
  channelTerminalSchema,
  channelTurnSteerFence,
  reconcileChannelTerminalDelivery,
} from './channel-terminal-delivery.js'
import { ChannelTaskSettings } from './channel-task-settings.js'
import { ChannelContinuationManager } from './channel-continuation-manager.js'
import {
  channelContinuationArguments,
  channelDispatchHandoff,
  claimChannelDispatch,
  classifyChannelInput,
  hasEarlierQueuedChannelDispatch,
} from './channel-conversation-dispatch.js'
import { ensureChannelLogicalPersona } from './channel-logical-persona.js'
import {
  callChannelLogicalHistory,
  channelLogicalHistoryAvailable,
  createChannelLogicalHistory,
} from './channel-logical-history.js'
import {
  channelBindingNavigation,
  channelCommandStatus,
  channelHistoryReadback,
  channelManagementReadback,
  channelPolicySet,
  channelStatusReadback,
} from './channel-management-readback.js'
import {
  type ProfileLogicalConversationOwner,
  profileLogicalConversationOwner,
} from './profile-logical-conversation-owner.js'
import { attachCreatedChannelBinding, channelBindingAction } from './channel-binding-action.js'
import { channelLogicalCommand } from './channel-logical-command.js'
import { attemptChannelIdlePriority } from './channel-idle-priority-attempt.js'
import { attemptChannelGroupPriority } from './channel-group-priority-attempt.js'
import { recoverChannelIdlePriorityJob } from './channel-idle-priority-status.js'
import { clearChannelIdlePriorityOffers } from './channel-idle-priority-revoke.js'
import { logicalContinuationManagement } from './logical-continuation-management.js'
import { assertChannelLogicalHandoff, confirmChannelLogicalHandoff } from './channel-logical-handoff.js'
import { finishChannelJob } from './channel-conversation-completion.js'
import { isChannelExternalSession } from './channel-external-records.js'
import { channelCommandReplyTarget } from './channel-reply-routing.js'
import {
  CHANNEL_COMMANDS,
  channelCommandDenied,
  channelCommandScope,
  channelGlobalCommandAllowed,
  channelPolicyAllows,
} from './channel-conversation-policy.js'
import type { ChannelControlPlaneBridge, ChannelTaskOrchestrator } from './channel-task-orchestrator.js'
import { createConsumerCoordinatorOrchestrator, prepareCoordinatorDispatch } from './channel-coordinator-prompt.js'
import type * as Conversation from './channel-conversation-store.js'
import { ChannelConversationStore } from './channel-conversation-store.js'
import { channelConsumerBusy, ChannelConsumerLifecycle } from './channel-consumer-lifecycle.js'
import { channelBind, channelUnbind } from './channel-consumer-bindings.js'
import { ChannelRuntimeSwitch } from './channel-runtime-switch.js'
import { parseChannelRuntimeSwitchCommand } from './channel-runtime-switch-command.js'
import { channelRuntimeSwitchBlocksJob } from './channel-runtime-switch-authority.js'
import { requestAgentRuntimeSwitch } from './channel-runtime-switch-agent.js'
import { reconcileDirectBindingTitles } from './channel-direct-title-reconcile.js'

export class ChannelConversationConsumer {
  private readonly deliveryClaims = new Set<string>()
  private readonly lifetime = new AbortController()
  private readonly timer: ReturnType<typeof setInterval>
  private pumping: Promise<void> | undefined
  private readonly sessionClaims = new Set<string>()
  private readonly reconciledDirectTitles = new Set<string>()
  readonly lifecycle = new ChannelConsumerLifecycle({
    pump: () => this.pumping,
    busy: () =>
      channelConsumerBusy(
        this.store.snapshot(),
        this.sessionClaims.size + this.deliveryClaims.size,
        this.taskSettings.busy,
      ),
    resume: () => void this.pump(),
  })
  private readonly logicalOwner: ProfileLogicalConversationOwner
  private readonly sourceFence: ProfileLogicalConversationOwner['fence']
  private readonly commandUsers = new ChannelCommandUsers()
  readonly userMemory: ReturnType<typeof channelUserMemoryComposition>
  private extraNative: (() => ChannelNativeSessions | undefined) | undefined
  private readonly sessionCommands: ChannelSessionCommands
  private readonly approvals: ChannelNativeApprovals
  readonly agentAccess = new ChannelAgentAccess(() => this.store.snapshot(), () => this.extraNative?.())
  readonly externalTasks = channelExternalTaskView(
    () => this.store.snapshot(),
    () => channelExternalTaskAuthority(this.extraNative?.()),
    {
      projections: () => this.coordinatorTaskProjections(),
      markArchived: ref => this.coordinatorTasks.markSessionArchived(ref),
    },
  )
  readonly coordinatorTasks: ChannelTaskOrchestrator
  private controlPlaneBridge: ChannelControlPlaneBridge | undefined
  readonly taskSettings: ChannelTaskSettings
  private readonly runtimeSwitch: ChannelRuntimeSwitch
  private readonly creationDefaults: ChannelCreationDefaults
  readonly questions: ChannelQuestions
  readonly continuation: ChannelContinuationManager
  private readonly logicalHistory?: ReturnType<typeof createChannelLogicalHistory>
  readonly memory
  readonly memoryAuthority
  readonly personas
  readonly feedback: ReturnType<typeof createChannelFeedback>
  private jobOffset = 0
  private constructor(
    private readonly store: ChannelConversationStore,
    private readonly input: ChannelConversationConsumerInput & { readonly file: string },
  ) {
    if (input.initiallyPaused) this.lifecycle.suspendBeforeAdmission()
    this.logicalOwner = profileLogicalConversationOwner(store)
    this.sourceFence = this.logicalOwner.fence
    if (input.appId && (input.logicalRuntime || input.logicalRecoveryRequired)) {
      this.logicalHistory = createChannelLogicalHistory({
        store,
        native: () => this.extraNative?.(),
        appId: input.appId,
        profileId: input.profileId,
      })
    }
    ;[this.memory, this.memoryAuthority, this.personas] = createChannelMemory(input.file)
    this.userMemory = channelUserMemoryComposition(store, this.lifetime.signal, this, input)
    this.feedback = createChannelFeedback(store, input, this.lifetime.signal)
    this.coordinatorTasks = createConsumerCoordinatorOrchestrator({
      store: this.store,
      controlPlane: () => this.controlPlaneBridge ?? this.input.controlPlane?.(),
      pump: () => void this.pump(),
      feedback: this.feedback,
      ...(this.input.defaultCwd ? { defaultCwd: this.input.defaultCwd } : {}),
      ...(this.input.report ? { report: this.input.report } : {}),
    })
    this.creationDefaults = new ChannelCreationDefaults(this.store)
    this.questions = new ChannelQuestions(this.store, this.input.access, () => {
      void this.pump()
    })
    this.continuation = new ChannelContinuationManager(this.store, () => this.extraNative?.(), this.sessionClaims)
    this.taskSettings = new ChannelTaskSettings({
      store: this.store,
      native: () => this.extraNative?.(),
      access: this.input.access,
      agent: this.agentAccess,
      ...(input.defaultRuntime ? { defaultRuntime: input.defaultRuntime } : {}),
      notify: (event, text, id) => this.commandReply(id, event, text),
      ...(this.input.report === undefined ? {} : { report: this.input.report }),
      ...(input.appId && input.logicalRuntime
        ? {
          logical: {
            appId: input.appId,
            profileId: input.profileId,
            fence: this.sourceFence,
            claims: this.sessionClaims,
          },
        }
        : {}),
    })
    this.runtimeSwitch = new ChannelRuntimeSwitch({
      store: this.store,
      file: input.file,
      native: () => this.extraNative?.(),
      tasks: this.taskSettings,
      access: this.input.access,
      sessionClaims: this.sessionClaims,
      sourceFence: this.sourceFence,
      creationDefaults: () => this.creationDefaults.read(),
      signal: this.lifetime.signal,
      wake: () => void this.pump(),
      notify: (event, text, id) => this.commandReply(id, event, text),
      ...(input.report ? { report: input.report } : {}),
    })
    this.sessionCommands = new ChannelSessionCommands({
      bindings: () => this.bindings(),
      native: () => this.extraNative?.(),
      allowed: (event, command) => channelPolicyAllows(this.store.policySnapshot().policy, 'command', event, command),
      unbind: id => this.bindingAction('unbind', id),
      tasks: this.taskSettings,
      denied: (event, command) => channelCommandDenied(this.store.policySnapshot().policy, event, command),
    })
    this.approvals = new ChannelNativeApprovals({
      bindings: () => this.bindings(),
      routineAllowed: (command, threadId, turnId) => this.agentAccess.routine(command, threadId, turnId),
      allowed: (event, command) => channelPolicyAllows(this.store.policySnapshot().policy, 'command', event, command),
      sendCard: (event, card) =>
        this.input.access()?.sendCard?.(event, card) ?? Promise.reject(new Error('CHANNEL_CARD_UNAVAILABLE')),
      updateCard: (event, messageId, card) =>
        this.input.access()?.updateCard?.(event, messageId, card)
          ?? Promise.reject(new Error('CHANNEL_CARD_UNAVAILABLE')),
      notify: (event, text, operation) => this.commandReply(operation, event, text),
      ...(this.input.report === undefined ? {} : { report: this.input.report }),
    })
    this.timer = setInterval(() => {
      void this.pump()
    }, 2_000)
    this.timer.unref()
  }
  static async open(input: ChannelConversationConsumerInput & { readonly file: string }) {
    return new ChannelConversationConsumer(await ChannelConversationStore.open(input.file), input)
  }
  permissionOperation(operation: string, value: unknown, metadata: unknown) {
    return channelPermissionOperation({
      operation,
      value,
      metadata,
      store: this.store,
      agent: this.agentAccess,
      users: this.commandUsers,
      access: this.input.access,
      signal: this.lifetime.signal,
    })
  }
  assertProgressNotice(token: unknown, source: ChannelEventRef | undefined, sessionId: string | undefined) {
    this.feedback.assertProgress(token, source, sessionId)
  }
  trackProgressDelivery(
    id: string,
    source: ChannelEventRef | undefined,
    session: string | undefined,
    turn: string | undefined,
  ) {
    this.feedback.trackDelivery(id, source, session, turn)
  }
  profileLogicalOwner() {
    return this.logicalOwner
  }
  logicalHistoryCall(params: unknown) {
    return callChannelLogicalHistory(this.logicalHistory, params)
  }
  enterNativeSourceOperation(method: string, params: Readonly<Record<string, unknown>>) {
    return this.sourceFence.enterNative(method, params)
  }
  isNativeSourceMigrating(threadId: string) {
    return this.sourceFence.isMigrating(threadId)
      || ChannelConversationStore.logicalSessionFenced(this.store.snapshot(), threadId)
  }
  assertNativeHandoff(method: string, params: Readonly<Record<string, unknown>>) {
    assertChannelLogicalHandoff(this.store.snapshot(), method, params, this.extraNative?.()?.logicalHandoffPermits)
  }
  bindings(): readonly Conversation.ChannelChatBinding[] {
    return Object.values(this.store.snapshot().bindings)
  }
  commandAllowed(event: ChannelEventRef, command: string): boolean {
    return channelPolicyAllows(this.store.policySnapshot().policy, 'command', event, command)
  }
  async requestRuntimeSwitch(event: ChannelEventRef, sessionId: string, value: unknown, metadata?: unknown) {
    return requestAgentRuntimeSwitch({
      store: this.store,
      agent: this.agentAccess,
      runtimeSwitch: this.runtimeSwitch,
      event,
      sessionId,
      value,
      metadata,
    })
  }
  runtimeSwitchStatus(event: ChannelEventRef, operationId?: string) {
    return this.runtimeSwitch.status(event, operationId)
  }
  setControlPlane(bridge: ChannelControlPlaneBridge | undefined) {
    this.controlPlaneBridge = bridge
    if (bridge) void this.pump()
  }
  coordinatorTaskProjections() {
    return this.coordinatorTasks.coordinatorTaskProjections()
  }
  setNativeExtras(native: () => ChannelNativeSessions | undefined) {
    if (this.personas) native()?.setPersonaRegistry?.(this.personas)
    native()?.attachChannelStore?.(this.store)
    this.extraNative = native
    this.continuation.attachContext()
    this.approvals.attach(native())
  }
  async cardAction(
    ref: import('@cordisx/channel-runtime').ChannelTenantRef,
    action: import('@larksuiteoapi/node-sdk').CardActionEvent,
  ) {
    return await channelLifecycleCardAction(
      {
        lifecycle: this.lifecycle,
        questions: this.questions,
        bindings: () => this.bindings(),
        tasks: this.taskSettings,
        approvals: this.approvals,
        reply: (id, event, text) => this.commandReply(id, event, text),
      },
      ref,
      action,
    )
  }
  async executionOperation(operation: string, args: Record<string, unknown>) {
    return channelExecutionDispatch(this.continuation, this.creationDefaults, this.extraNative?.(), operation, args)
  }
  modelPriorityOperation(operation: string, args: Record<string, unknown>) {
    return operation.startsWith('failure-notices')
      ? channelFailureNoticeConfigOperation(this.store, operation, args)
      : channelModelPriorityOperation(this.store, operation, args)
  }
  managementReadback() {
    return channelManagementReadback(this.store.snapshot())
  }
  logicalProfilePreference(operation: string, value: unknown) {
    return logicalContinuationManagement(
      {
        owner: this.logicalOwner,
        ...(this.input.appId ? { appId: this.input.appId } : {}),
        profileId: this.input.profileId,
        available: !!(this.input.logicalRuntime || this.input.logicalRecoveryRequired),
        recoveryRequired: !!this.input.logicalRecoveryRequired,
      },
      operation,
      value,
    )
  }
  async bindingNavigation(id: string) {
    return channelBindingNavigation(() => this.bindings(), this.extraNative?.(), this.lifetime.signal, id)
  }
  async bindingLabels(ids?: readonly string[]) {
    return channelBindingLabels(this.bindings(), this.input.access(), this.extraNative?.(), ids)
  }
  policy() {
    return this.store.policySnapshot()
  }
  async policySet(value: unknown, expectedRevision: number) {
    const result = await channelPolicySet(this.store, value, expectedRevision)
    void this.pump()
    return result
  }
  async bindingAction(action: 'archive' | 'restore' | 'unbind', id: string): Promise<boolean> {
    return channelBindingAction(
      this.store,
      action,
      id,
      sessionId => this.sourceFence.isMigrating(sessionId),
      id => clearChannelIdlePriorityOffers(this.logicalOwner.idlePriorityOffers, id),
    )
  }
  private bindingContext() {
    return {
      store: this.store,
      profileId: this.input.profileId,
      native: () => this.input.native(),
      access: () => this.input.access(),
      signal: this.lifetime.signal,
      sourceFence: this.sourceFence,
      logicalOwner: this.logicalOwner,
    }
  }
  async bind(value: unknown, sessionId: string): Promise<Conversation.ChannelChatBinding> {
    return await channelBind(this.bindingContext(), value, sessionId)
  }
  async unbind(value: unknown, sessionId: string): Promise<number> {
    return await channelUnbind(this.bindingContext(), value, sessionId)
  }
  status(sessionId?: string) {
    return channelStatusReadback(this.store.snapshot(), sessionId)
  }
  claimDeliveryIds(ids: readonly string[]): () => void {
    if (new Set(ids).size !== ids.length || ids.some(id => this.deliveryClaims.has(id))) {
      throw new Error('CHANNEL_DELIVERY_BUSY')
    }
    for (const id of ids) this.deliveryClaims.add(id)
    return () => {
      for (const id of ids) this.deliveryClaims.delete(id)
    }
  }
  selectReplyMode(value: unknown, sessionId: string, turnId?: string) {
    return selectChannelReplyMode(this.store, this.lifetime.signal, value, sessionId, turnId)
  }
  history(value: unknown, sessionId: string) {
    return channelHistoryReadback(this.store.snapshot(), this.input.access(), value, sessionId)
  }
  async receive(
    recordId: string,
    message: ChannelUserInput,
    mentionedBot = false,
    persisted = true,
    addressing?: ChannelCommandAddressing,
  ): Promise<void> {
    if (this.lifetime.signal.aborted) return
    const fresh = await storeChannelInput(this.store, { recordId, message, mentionedBot, persisted, addressing })
    if (fresh) this.feedback.inputReceived(recordId, message.source.event)
    void this.pump()
  }
  private async catchup(): Promise<void> {
    await catchupChannelInputs(this.store, this.input.access(), this.lifetime.signal, this.receive.bind(this))
  }
  async pump(): Promise<void> {
    if (this.lifetime.signal.aborted || this.lifecycle.suspended || this.pumping) return this.pumping
    if (this.input.logicalRecoveryRequired && !this.store.hasCommitBarrier()) return
    this.pumping = (async () => {
      this.extraNative?.()?.attachChannelStore?.(this.store)
      this.approvals.attach(this.extraNative?.())
      this.feedback.sync()
      await this.approvals.expire()
      void this.taskSettings.pump().catch(() => this.input.report?.('CHANNEL_TASK_SETTINGS_UNAVAILABLE'))
      await this.catchup()
      for (
        const record of Object.values(this.store.snapshot().inputs).filter(record => record.persisted && !record.routed)
          .slice(0, 100)
      ) {
        await this.route(record)
      }
      await this.runtimeSwitch.pump()
      await this.coordinatorTasks.pump()
      const jobs = Object.values(this.store.snapshot().jobs).filter(job =>
        ['queued', 'running', 'replying', 'reconciliation-required'].includes(job.state)
        || job.state === 'failed' && job.failureNotice === 'pending'
      )
      const offset = jobs.length ? this.jobOffset % jobs.length : 0
      const selected = [...jobs.slice(offset), ...jobs.slice(0, offset)].slice(0, 8)
      this.jobOffset = offset + selected.length
      await Promise.all(selected.map(async job => {
        try {
          await this.advance(job)
          await channelFailureNotice(this.store, job.id, this.input.access(), this.reply.bind(this), this.input.report)
          this.feedback.jobUpdated(job.recordId)
          await this.feedback.completed(job.recordId).catch(() =>
            this.input.report?.('CHANNEL_FEEDBACK_COMPLETION_UNKNOWN')
          )
        } catch (error) {
          await recordChannelDispatchFailure(this.store, job.id, error, this.input.report)
          await channelFailureNotice(this.store, job.id, this.input.access(), this.reply.bind(this), this.input.report)
          this.feedback.jobUpdated(job.recordId)
        }
      }))
      await this.continuation.pumpIdle(this.lifetime.signal)
      await this.feedback.catchup()
      await this.continuation.pumpLive()
      const s = this.store.snapshot(), a = this.input.access(), n = this.extraNative?.()
      void reconcileDirectBindingTitles(s, a, n, this.reconciledDirectTitles, this.lifetime.signal)
    })().catch(error =>
      this.input.report?.(
        error instanceof Error && /^[A-Z_]+$/u.test(error.message)
          ? error.message
          : 'CHANNEL_CONSUMER_FAILED',
      )
    ).finally(() => {
      this.pumping = undefined
    })
    return this.pumping
  }
  private async route(record: Conversation.ChannelConversationInput): Promise<void> {
    if (this.lifetime.signal.aborted) return
    const state = this.store.snapshot(), event = record.input.source.event, policy = state.policy
    const { received, addressed, command } = classifyChannelInput(record, policy)
    if (received) {
      await this.store.mutate(state => {
        state.inputs[record.recordId]!.accepted = true
      })
    }
    if (
      received && addressed && policy.enabled && command
    ) {
      // A runtime switch reserves its intent and consumes the input in one commit.
      if (command[1] !== 'runtime' || /^status(?:\s+\S+)?$/u.test((command[2] ?? '').trim())) {
        await this.store.mutate(state => {
          state.inputs[record.recordId]!.routed = true
        })
      }
      try {
        if ((CHANNEL_COMMANDS as readonly string[]).includes(command[1]!)) {
          await this.command(record, command[1]!, command[2] ?? '')
        } else {await this.commandReply(
            record.recordId + ':unknown-command',
            event,
            `未找到指令 /${command[1]}。用 /help 查看可用指令。`,
          )}
      } catch (error) {
        const code = error instanceof Error && /^[A-Z_]+$/u.test(error.message) ? error.message : 'COMMAND_FAILED'
        if (command[1] === 'runtime') {
          if (this.runtimeSwitch.owns(record.recordId)) return
          await this.store.mutate(state => {
            state.inputs[record.recordId]!.routed = true
          })
          void this.runtimeSwitch.reject(record.recordId)
            .catch(() => this.input.report?.('CHANNEL_RUNTIME_SWITCH_REACTION_UNAVAILABLE'))
        }
        await this.commandReply(
          record.recordId + ':command-error',
          event,
          `/${command[1]} 未完成：${code}。\n${channelCommandHelp(command[1])}`,
        )
      }
      return
    } else if (received && addressed && policy.enabled && channelDispatchAllowed(state, event)) {
      this.feedback.accepted(record.recordId)
      // Acknowledge receipt before a busy conversation is ready to create a job.
      void this.feedback.received(record.recordId).catch(() => this.input.report?.('CHANNEL_FEEDBACK_UNAVAILABLE'))
      const waiting = await this.store.mutate(state => {
        const bindings = Object.values(state.bindings).filter(binding =>
          binding.state === 'active'
          && binding.mode === 'deliver' && record.sequence >= binding.fromSequence
          && sameConversation(binding.channel, event)
        )
        for (const binding of bindings) {
          const id = `channel:${identity([record.recordId, binding.sessionId])}`
          state.jobs[id] ??= {
            id,
            recordId: record.recordId,
            bindingId: binding.id,
            sessionId: binding.sessionId,
            autoCreate: false,
            state: 'queued',
          }
        }
        if (
          !bindings.length && policy.autoCreate
          && !Object.values(state.bindings).some(binding => sameConversation(binding.channel, event))
        ) {
          if (
            Object.values(state.jobs).some(job =>
              job.autoCreate && state.inputs[job.recordId]
              && sameConversation(state.inputs[job.recordId]!.input.source.event, event)
              && !['failed', 'cancelled', 'completed'].includes(job.state)
            )
          ) return true
          const id = `channel:${identity([record.recordId, 'create'])}`
          state.jobs[id] ??= { id, recordId: record.recordId, autoCreate: true, state: 'queued' }
        }
        return false
      })
      if (waiting) return
      void this.feedback.routed(record.recordId).catch(() => this.input.report?.('CHANNEL_FEEDBACK_UNAVAILABLE'))
    }
    await this.store.mutate(state => {
      state.inputs[record.recordId]!.routed = true
    })
    await this.feedback.routed(record.recordId)
  }
  private async command(
    record: Conversation.ChannelConversationInput,
    command: string,
    argument: string,
  ): Promise<void> {
    const event = record.input.source.event
    if (
      ![
        'choose',
        'permissions',
        'work-mode',
        'runtime',
        ...CHANNEL_MODEL_COMMANDS,
      ].includes(command)
      && !channelPolicyAllows(this.store.policySnapshot().policy, 'command', event, command)
    ) {
      await this.commandReply(
        record.recordId + ':command-denied',
        event,
        `当前用户没有执行 /${command} 的权限。可在 CordisX 的用户组与指令规则中配置。`,
      )
      return
    }
    const handled = await this.sessionCommands.handle(event, command, argument)
    if (handled !== undefined) {
      await this.commandReply(record.recordId + ':command', event, handled)
      return
    }
    if (command === 'runtime') {
      const status = /^status(?:\s+(\S+))?$/u.exec(argument.trim())
      if (status) {
        await this.commandReply(
          record.recordId + ':command',
          event,
          JSON.stringify(this.runtimeSwitch.status(event, status[1])),
        )
        return
      }
      const args = parseChannelRuntimeSwitchCommand(argument)
      await this.runtimeSwitch.request({ recordId: record.recordId, kind: 'command', ...args })
      await this.commandReply(record.recordId + ':command', event, '已接收切换请求；会在当前任务安全结束后交接。')
      return
    }
    if (command === 'continue-provider') {
      const desktopGrant = this.input.logicalRecoveryRequired && this.store.hasCommitBarrier()
        && argument.trim().startsWith('authorize-desktop ')
      const message = await channelLogicalCommand({
        store: this.store,
        native: this.input.logicalRuntime || desktopGrant ? this.extraNative?.() : undefined,
        fence: this.sourceFence,
        claims: this.sessionClaims,
        ...((this.input.logicalRuntime || desktopGrant || ['auto-off', 'group-auto-off'].includes(argument.trim()))
            && this.input.appId
          ? { appId: this.input.appId }
          : {}),
        ...(desktopGrant ? { desktopGrants: this.logicalOwner.desktopChannelGrants } : {}),
        idlePriorityOffers: this.logicalOwner.idlePriorityOffers,
        profileId: this.input.profileId,
        event,
        recordId: record.recordId,
        argument,
      })
      await this.commandReply(record.recordId + ':command', event, message)
      return
    }
    if (command === 'approvals' || command === 'approve' || command === 'deny') {
      const [id, mode, extra] = argument.trim().split(/\s+/u)
      if (
        command === 'approvals' && argument.trim() || command === 'deny' && mode || extra
        || mode && !['once', 'session'].includes(mode)
      ) throw new Error('INVALID_COMMAND_ARGUMENTS')
      const result = command === 'approvals'
        ? this.approvals.list(event)
        : await this.approvals.answer(
          event,
          id || undefined,
          command === 'deny' ? 'decline' : mode === 'session' ? 'acceptForSession' : 'accept',
        )
      await this.commandReply(record.recordId + ':command', event, result)
      return
    }
    if (command === 'bind') {
      if (argument === 'new') {
        const id = `channel:${identity([record.recordId, 'explicit-create'])}`
        await this.store.mutate(state => {
          state.jobs[id] ??= {
            id,
            recordId: record.recordId,
            autoCreate: true,
            creationReason: 'bind-command',
            state: 'queued',
          }
        })
        await this.commandReply(record.recordId + ':command', event, '已提交创建并绑定；完成后可用 /bind-status 查看。')
        return
      }
      if (!isThread(argument)) {
        await this.commandReply(record.recordId + ':command', event, 'Usage: /bind <Codex chat ID>')
        return
      }
      await this.bind({ channel: eventThread(event), mode: 'deliver', autoReply: true }, argument)
    } else if (command === 'unbind') {
      if (argument && !isThread(argument)) {
        await this.commandReply(record.recordId + ':command', event, 'Usage: /unbind [Codex chat ID]')
        return
      }
      for (
        const binding of this.bindings().filter(binding =>
          sameConversation(binding.channel, event)
          && (!argument || binding.sessionId === argument)
        )
      ) await this.bindingAction('unbind', binding.id)
    } else if (['messages-on', 'messages-off', 'allow-user', 'deny-user', 'reset-user', 'wake'].includes(command)) {
      const parts = argument.trim().split(/\s+/u).filter(Boolean)
      const global = parts.includes('--global')
      if (global && !channelGlobalCommandAllowed(this.store.policySnapshot().policy, event, command)) {
        await this.commandReply(record.recordId + ':command-denied', event, '当前用户没有修改全局策略的权限。')
        return
      }
      let userArgument = parts.filter(part => part !== '--global').join(' ')
      if (
        ['messages-on', 'messages-off'].includes(command) && userArgument
        || command.includes('user') && !userArgument
        || command === 'wake' && !userArgument
      ) {
        await this.commandReply(record.recordId + ':command', event, `Invalid /${command} arguments`)
        return
      }
      if (command.includes('user')) {
        const access = this.input.access()
        const resolved = await this.commandUsers.resolve({
          event,
          command,
          argument: userArgument,
          global,
          ...(access?.generation === undefined ? {} : { generation: access.generation }),
          ...(record.addressing === undefined ? {} : { addressing: record.addressing }),
          ...(access?.users === undefined ? {} : { directory: () => access.users!(event) }),
        })
        if ('message' in resolved) {
          await this.commandReply(record.recordId + ':command', event, resolved.message)
          return
        }
        if (access?.generation !== this.input.access()?.generation) {
          await this.commandReply(record.recordId + ':command', event, '连接已变化，请重新指定目标用户。')
          return
        }
        userArgument = resolved.userId
      }
      const scope = channelCommandScope(event, global)
      if (this.lifetime.signal.aborted) return
      const applied = await this.store.mutate(state => {
        // Name lookup is asynchronous. A policy change during lookup must still control this effect.
        if (
          !state.policy.enabled || !channelPolicyAllows(state.policy, 'command', event, command)
          || global && !channelGlobalCommandAllowed(state.policy, event, command)
        ) return false
        channelTaskPolicyChange(state, scope, command, userArgument)
        return true
      })
      if (!applied) return
    }
    await this.commandReply(
      record.recordId + ':command',
      event,
      command.endsWith('status')
        ? channelCommandStatus(this.store.snapshot(), event)
        : `/${command}: completed`,
    )
  }
  private async advance(job: Conversation.ChannelConversationJob): Promise<void> {
    const state = this.store.snapshot(), record = state.inputs[job.recordId], native = this.input.native()
    if (!record || !native || this.lifetime.signal.aborted) return
    if (state.runtimeSwitches?.[job.id]?.state === 'unknown') return
    const event = record.input.source.event
    if (job.state === 'reconciliation-required') {
      if (job.code === 'CHANNEL_TERMINAL_DELIVERY_UNRESOLVED') {
        await reconcileChannelTerminalDelivery(this.store, this.input.access(), job.id)
        return
      }
      if (job.code === 'CHANNEL_STEER_FINAL_UNRESOLVED') {
        const fence = channelTurnSteerFence(this.store.snapshot(), job)
        if (!fence.dispatching && !fence.uncertain) {
          await this.store.mutate(state => {
            const current = state.jobs[job.id]
            if (current?.state !== 'reconciliation-required' || current.code !== job.code) return
            const latest = channelTurnSteerFence(state, current)
            if (latest.dispatching || latest.uncertain) return
            current.state = 'running'
            delete current.code
            channelTerminalSchema(state)
          })
        }
        return
      }
      if (job.code === 'IDLE_PRIORITY_MIGRATION_UNCERTAIN' || job.code === 'GROUP_PRIORITY_EFFECT_UNCERTAIN') return
      return await reconcileChannelJob(this.store, native, job, record, this.input.profileId)
    }
    if (job.state === 'queued') {
      if (channelRuntimeSwitchBlocksJob(state, job)) return
      if (!state.policy.enabled || (!job.coordinatorCallbackId && !channelDispatchAllowed(state, event))) return
      if (await recoverChannelIdlePriorityJob(this.store, job.id)) return
      if (job.sessionId && ChannelConversationStore.logicalSourceFenced(state, job.sessionId)) return
      if (job.bindingId && state.bindings[job.bindingId]?.state !== 'active') {
        await this.store.mutate(state => {
          state.jobs[job.id]!.state = 'cancelled'
        })
        return
      }
      const steerOwner = {
        store: this.store,
        access: this.input.access,
        signal: this.lifetime.signal,
        claims: this.sessionClaims,
        ready: (sessionId: string) => this.taskSettings.ready(sessionId),
        memoryContext: channelUserMemoryDispatch(this.userMemory.context, native, job.id),
      }
      if (
        job.sessionId
        && Object.values(state.jobs).some(other =>
          other.id !== job.id && other.sessionId === job.sessionId
          && channelJobBlocks(state, other)
        )
      ) {
        if (!job.coordinatorCallbackId) await steerChannelQueued(steerOwner, job, record, native)
        return
      }
      if (hasEarlierQueuedChannelDispatch(state, job)) return
      if (job.sessionId && (!this.taskSettings.ready(job.sessionId) || this.sessionClaims.has(job.sessionId))) return
      if (
        job.sessionId && ['dispatching', 'unknown'].includes(state.continuations[job.sessionId]?.intent?.state ?? '')
      ) return
      if (await this.taskSettings.recover(job, event)) return
      if (await steerChannelGoalQueued(steerOwner, job, record, native)) return
      if (
        this.input.logicalRuntime && this.store.hasCommitBarrier() && await attemptChannelGroupPriority({
          store: this.store,
          native: this.extraNative?.(),
          access: this.input.access,
          fence: this.sourceFence,
          claims: this.sessionClaims,
          appId: this.input.appId,
          profileId: this.input.profileId,
          event,
          job,
          signal: this.lifetime.signal,
        })
      ) return
      if (
        this.input.logicalRuntime && this.store.hasCommitBarrier() && await attemptChannelIdlePriority({
          store: this.store,
          native: this.extraNative?.(),
          fence: this.sourceFence,
          claims: this.sessionClaims,
          appId: this.input.appId,
          profileId: this.input.profileId,
          event,
          job,
          signal: this.lifetime.signal,
        })
      ) return
      if (job.sessionId) this.sessionClaims.add(job.sessionId)
      let continuation: Awaited<ReturnType<ChannelContinuationManager['reserve']>>
      try {
        continuation = job.sessionId
          ? await this.continuation.reserve(job.sessionId, 'auto')
          : undefined
        const dispatching = await this.store.mutate(state => claimChannelDispatch(state, job, event, continuation))
        if (!dispatching) return
        if (this.lifetime.signal.aborted) {
          await this.store.mutate(state => {
            if (continuation) {
              this.continuation.failDispatch(state, continuation, job.id)
            } else state.jobs[job.id]!.state = 'queued'
          })
          return
        }
        const captured = this.store.snapshot()
        const defaults = captured.jobs[job.id]!.replyDefaults!
        const message: ChannelUserInput = job.creationReason === 'bind-command'
          ? {
            ...record.input,
            content: [{
              type: 'text' as const,
              text:
                'The user requested creating and binding this chat through /bind new. The Host has processed the command. Wait for subsequent channel messages; do not execute /bind again or send an unsolicited greeting.',
            }],
          }
          : record.input
        const baseContext = await this.input.access()?.messageContext?.(message, record.addressing)
          .catch(() => undefined) ?? channelMessageContext(message, record.addressing)
        const logicalHistory = !continuation && channelLogicalHistoryAvailable(captured, event, job.sessionId)
        if (!await ensureChannelLogicalPersona(this.personas, this.store, job.id, event, this.input)) return
        const enrichedContext = await channelUserMemoryDispatch(this.userMemory.context, native, job.id)(
          record,
          continuation ? undefined : job.sessionId,
          baseContext,
        )
        const context = { ...enrichedContext, mentionedBot: record.mentionedBot === true }
        const handoff = await channelDispatchHandoff(this.store, job.id, event)
        if (handoff === false) return
        const selected = await selectChannelCreationModel({
          store: this.store,
          captured,
          tasks: this.taskSettings,
          event,
          jobId: job.id,
          autoCreate: job.autoCreate,
          continuing: !!continuation,
          signal: this.lifetime.signal,
          ...(native.priorityPreflight ? { preflight: native.priorityPreflight.bind(native) } : {}),
          ...(native.priorityEvidence ? { evidence: native.priorityEvidence.bind(native) } : {}),
          ...(native.priorityExternalEvidence
            ? { externalEvidence: native.priorityExternalEvidence.bind(native) }
            : {}),
        }).catch(error => channelCreationSelectionFailure(this.store, captured, event, job.id, error))
        if (selected.state === 'stop') return
        const prepared = prepareCoordinatorDispatch({
          state: captured,
          job: captured.jobs[job.id]!,
          event,
          message,
          context,
          creationOverrides: job.autoCreate ? this.creationDefaults.read().settings : undefined,
          orchestrator: this.coordinatorTasks,
        })
        const result = await native.start(
          job.id,
          prepared.message,
          continuation ? undefined : job.sessionId,
          this.lifetime.signal,
          { ...defaults, enabled: captured.jobs[job.id]!.finalDeliveryEnabled === true },
          prepared.context,
          selected.settings,
          prepared.creationOverrides,
          ...channelContinuationArguments(continuation, this.continuation, logicalHistory, handoff),
          ...(selected.fence || selected.globalDefault !== undefined
            ? [async () =>
              (!selected.fence || channelPriorityFenceCurrent(this.store, selected.fence, event, job.id))
              && (selected.globalDefault === undefined
                || await this.taskSettings.defaultRuntime() === selected.globalDefault)] as const
            : []),
        )
        const sourceCurrent = !continuation
          || result.state === 'running' && await this.continuation.sourceCurrent(continuation)
        await this.store.mutate(state => {
          const input = state.inputs[job.recordId]
          if (input && context.sender.name && !input.addressing?.senderName) {
            state.inputs[job.recordId] = {
              ...input,
              addressing: { mentions: input.addressing?.mentions ?? [], senderName: context.sender.name },
            }
          }
          const current = state.jobs[job.id]!
          if (
            continuation
            && !this.continuation.finishDispatch(
              state,
              continuation,
              job.id,
              sourceCurrent ? result : { ...result, state: 'reconciliation-required' },
            )
          ) return
          if (result.state === 'running' && result.sessionId && result.turnId) {
            confirmChannelLogicalHandoff(state, job.id, result.sessionId, result.turnId)
          }
          current.state = result.state === 'busy' ? 'queued' : result.state
          if (result.state === 'failed' || result.state === 'reconciliation-required') {
            current.failureNotice ??= 'pending'
          }
          if (result.sessionId) current.sessionId = result.sessionId
          if (result.turnId) current.turnId = result.turnId
          if (result.code) current.code = result.code
          if (job.autoCreate && result.sessionId) {
            attachCreatedChannelBinding(state, current, record, result.sessionId, this.input.profileId)
          }
        })
      } catch (error) {
        if (continuation) {
          await this.store.mutate(state => {
            this.continuation.failDispatch(state, continuation!, job.id)
          })
        }
        throw error
      } finally {
        if (job.sessionId) this.sessionClaims.delete(job.sessionId)
      }
      return
    }
    await finishChannelJob(
      {
        store: this.store,
        native,
        signal: this.lifetime.signal,
        access: this.input.access,
        reply: this.reply.bind(this),
      },
      job,
      event,
    )
  }
  private readonly replies = channelConsumerReplies({
    access: () => this.input.access(),
    signal: this.lifetime.signal,
    policy: () => this.store.policySnapshot().policy,
    report: code => this.input.report?.(code),
  })
  private readonly reply = this.replies.reply
  private readonly commandReply = this.replies.command
  async dispose(): Promise<void> {
    this.lifetime.abort()
    this.feedback.dispose()
    clearInterval(this.timer)
    await this.pumping
    this.commandUsers.dispose()
    this.sessionCommands.dispose()
    this.approvals.dispose()
    this.coordinatorTasks.dispose()
    this.continuation.dispose()
    await this.taskSettings.close()
    this.logicalOwner.desktopChannelGrants.clear()
    this.logicalOwner.idlePriorityOffers.clear()
    await this.store.close()
  }
  sendAllowed(event: ChannelEventRef): boolean {
    return channelPolicyAllows(this.store.policySnapshot().policy, 'send', event)
  }
}
