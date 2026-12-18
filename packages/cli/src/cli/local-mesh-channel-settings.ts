import type { ChannelEventRef, ChannelTenantRef } from '@cordisx/channel-runtime'
import {
  effectiveConversationContinuation,
  findConversationAutoReplyScope,
  upsertConversationAutoReplyScope,
  upsertConversationContinuationScope,
} from '../launcher/channel-continuation-scopes.js'
import type { ChannelConversationConsumer } from '../launcher/channel-conversation-consumer.js'
import {
  type ChannelConversationPolicy,
  type ChannelDispatchModeRule,
  channelSameScope,
  parseChannelConversationPolicy,
  resolveChannelDispatchMode,
} from '../launcher/channel-conversation-policy.js'
import type { ChannelChatBinding, ChannelConversationState } from '../launcher/channel-conversation-store.js'
import { parseLivePolicy } from '../launcher/channel-live-policy.js'
import { channelReplyDefaults, type ChannelReplyRule } from '../launcher/channel-reply-routing.js'
import type { LocalChannelService } from '../launcher/channel-service.js'
import {
  type ChannelTaskDefault,
  channelTaskDefaults,
  type ChannelTaskPatch,
  parseChannelTaskPatch,
} from '../launcher/channel-task-config.js'
import { parseModelReasoningCapabilities } from '../model-reasoning-capabilities.js'
import type { MeshChannelConversationKind } from '../mesh/channel-chat-types.js'
import type {
  MeshChannelConversationCatalogModel,
  MeshChannelConversationCatalogProvider,
  MeshChannelConversationCatalogRuntime,
  MeshChannelConversationPolicyEffective,
  MeshChannelConversationPolicyOverride,
  MeshChannelConversationSettingsCatalog,
  MeshChannelConversationSettingsPatchRequest,
  MeshChannelConversationSettingsResponse,
  MeshChannelConversationTaskValues,
} from '../mesh/channel-settings-types.js'
import type { MeshLocalTaskBridge } from '../mesh/http-routes.js'
import { resolveMeshLocalModelsCatalog } from '../mesh/http-routes-task-catalog.js'
import { bounded, sameTenant } from './local-mesh-channel-chat-helpers.js'

const CATALOG_TIMEOUT_MS = 3_000

const DEFAULT_RUNTIME_LABELS: Readonly<Record<string, string>> = {
  codex: 'Codex',
  'claude-code': 'Claude Code',
  agy: 'Antigravity',
  dsh: 'DSH',
}

const DEFAULT_CHANNEL_RUNTIMES = ['codex', 'claude-code', 'agy', 'dsh'] as const
const TASK_PATCH_FIELDS = ['runtime', 'providerId', 'model', 'effort', 'fast', 'projectId'] as const
const SCOPE_FIELDS = ['adapterId', 'accountId', 'tenantId', 'conversationId'] as const

const BENIGN_LIVE_TASK_SYNC_ERRORS = new Set([
  'RUNTIME_CHANGE_REQUIRES_NEW_SESSION',
  'NATIVE_BACKEND_UNAVAILABLE',
  'MODEL_CATALOG_UNAVAILABLE',
  'CHANNEL_TARGET_NOT_BOUND',
  'TASK_CHANGE_PENDING',
  'REVISION_CONFLICT',
  'CONTINUATION_PENDING',
  'SELECTION_OUTSIDE_CATALOG',
  'AMBIGUOUS_MODEL_PROVIDER',
  'EMPTY_TASK_PATCH',
  'FAST_NOT_SUPPORTED',
  'MODEL_EFFORT_UNAVAILABLE',
  'MODEL_EFFORT_UNSUPPORTED',
])

export interface LocalMeshChannelSettingsContext {
  readonly service: LocalChannelService
  readonly ref: ChannelTenantRef
  readonly connectionToken: string
  readonly consumer?: ChannelConversationConsumer | undefined
  readonly nodeId: string
  readonly taskBridge?: MeshLocalTaskBridge | undefined
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function findActiveBinding(
  state: ChannelConversationState,
  ref: ChannelTenantRef,
  conversationId: string,
  preferredKind?: MeshChannelConversationKind,
): ChannelChatBinding | undefined {
  const candidates = Object.values(state.bindings).filter(
    binding =>
      binding.state === 'active'
      && sameTenant(binding.channel, ref)
      && binding.channel.conversationId === conversationId,
  )
  if (candidates.length === 0) return undefined
  const filtered = preferredKind
    ? candidates.filter(binding => binding.channel.kind === preferredKind)
    : candidates
  const pool = filtered.length > 0 ? filtered : candidates
  return [...pool].sort(
    (left, right) =>
      right.fromSequence - left.fromSequence
      || right.createdAt.localeCompare(left.createdAt)
      || left.id.localeCompare(right.id),
  )[0]
}

function resolveEffectiveWakePrefixes(
  policy: ChannelConversationPolicy,
  event: ChannelEventRef,
): readonly string[] {
  const applicable = policy.wakePrefixes.filter(item =>
    SCOPE_FIELDS.every(key => item[key] === undefined || item[key] === event[key])
  )
  if (applicable.length === 0) return []
  const specificity = (item: (typeof applicable)[number]) => SCOPE_FIELDS.filter(key => item[key] !== undefined).length
  const max = Math.max(...applicable.map(specificity))
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of applicable) {
    if (specificity(item) !== max) continue
    for (const prefix of item.prefixes) {
      if (!seen.has(prefix)) {
        seen.add(prefix)
        out.push(prefix)
      }
    }
  }
  return out
}

function runtimeLabelFor(id: string): string {
  return DEFAULT_RUNTIME_LABELS[id] ?? id
}

export async function buildConversationSettingsCatalog(
  consumer: ChannelConversationConsumer | undefined,
  taskBridge: MeshLocalTaskBridge | undefined,
): Promise<MeshChannelConversationSettingsCatalog> {
  const runtimeMap = new Map<string, { id: string; label: string; available: boolean }>()
  for (const id of DEFAULT_CHANNEL_RUNTIMES) {
    runtimeMap.set(id, { id, label: runtimeLabelFor(id), available: false })
  }
  const providerMap = new Map<string, MeshChannelConversationCatalogProvider>()
  const modelMap = new Map<string, MeshChannelConversationCatalogModel>()

  const [channelList, meshCatalog] = await Promise.all([
    consumer?.taskSettings
      ? bounded(
        consumer.taskSettings.call('model-list', {}).catch(() => undefined),
        undefined,
        CATALOG_TIMEOUT_MS,
      )
      : Promise.resolve(undefined),
    taskBridge
      ? bounded(
        resolveMeshLocalModelsCatalog({ taskBridge }).catch(() => undefined),
        undefined,
        CATALOG_TIMEOUT_MS,
      )
      : Promise.resolve(undefined),
  ])

  const listObj = asObject(channelList)
  if (listObj && Array.isArray(listObj.runtimes)) {
    for (const rawRuntime of listObj.runtimes) {
      const rt = asObject(rawRuntime)
      const runtimeId = typeof rt?.id === 'string' && rt.id.trim() ? rt.id.trim() : undefined
      if (!runtimeId) continue
      const providersRaw = Array.isArray(rt?.providers) ? rt.providers : []
      const available = rt?.status === 'ok' || providersRaw.length > 0
      const existingRuntime = runtimeMap.get(runtimeId)
      runtimeMap.set(runtimeId, {
        id: runtimeId,
        label: existingRuntime?.label ?? runtimeLabelFor(runtimeId),
        available: (existingRuntime?.available ?? false) || available,
      })

      for (const rawProvider of providersRaw) {
        const prov = asObject(rawProvider)
        const providerId = typeof prov?.providerId === 'string' && prov.providerId.trim()
          ? prov.providerId.trim()
          : undefined
        if (!providerId) continue
        const displayName = (typeof prov?.displayName === 'string' && prov.displayName.trim())
          || (typeof prov?.label === 'string' && prov.label.trim())
          || (typeof prov?.name === 'string' && prov.name.trim())
          || providerId
        const serviceId = typeof prov?.serviceId === 'string' && prov.serviceId.trim()
          ? prov.serviceId.trim()
          : undefined
        const serviceLabel = typeof prov?.serviceLabel === 'string' && prov.serviceLabel.trim()
          ? prov.serviceLabel.trim()
          : undefined
        if (!providerMap.has(providerId)) {
          providerMap.set(providerId, {
            providerId,
            displayName,
            runtimeId,
            ...(serviceId !== undefined ? { serviceId } : {}),
            ...(serviceLabel !== undefined ? { serviceLabel } : {}),
          })
        }

        const modelsRaw = Array.isArray(prov?.models) ? prov.models : []
        for (const rawModel of modelsRaw) {
          const mdl = asObject(rawModel)
          const id = typeof mdl?.id === 'string' && mdl.id.trim() ? mdl.id.trim() : undefined
          if (!id) continue
          const modelDisplayName = (typeof mdl?.displayName === 'string' && mdl.displayName.trim())
            || (typeof mdl?.label === 'string' && mdl.label.trim())
            || (typeof mdl?.name === 'string' && mdl.name.trim())
            || undefined
          const efforts = parseModelReasoningCapabilities(mdl?.reasoningCapabilities)?.efforts
          const supportsFast = typeof mdl?.supportsFastMode === 'boolean' ? mdl.supportsFastMode : undefined
          const key = `${providerId}\0${id}`
          if (!modelMap.has(key)) {
            modelMap.set(key, {
              id,
              providerId,
              ...(modelDisplayName !== undefined ? { displayName: modelDisplayName } : {}),
              runtimeId,
              ...(efforts && efforts.length > 0 ? { effortLevels: [...efforts] } : {}),
              ...(supportsFast !== undefined ? { supportsFast } : {}),
            })
          }
        }
      }
    }
  }

  if (meshCatalog) {
    for (const provider of meshCatalog.providers) {
      const runtimeId = provider.runtimeId?.trim() || undefined
      if (runtimeId) {
        const existingRuntime = runtimeMap.get(runtimeId)
        runtimeMap.set(runtimeId, {
          id: runtimeId,
          label: existingRuntime?.label ?? runtimeLabelFor(runtimeId),
          available: true,
        })
      }
      const existingProvider = providerMap.get(provider.providerId)
      providerMap.set(provider.providerId, {
        providerId: provider.providerId,
        displayName: provider.displayName || existingProvider?.displayName || provider.providerId,
        ...(runtimeId !== undefined
          ? { runtimeId }
          : existingProvider?.runtimeId !== undefined
          ? { runtimeId: existingProvider.runtimeId }
          : {}),
        ...(provider.serviceId !== undefined
          ? { serviceId: provider.serviceId }
          : existingProvider?.serviceId !== undefined
          ? { serviceId: existingProvider.serviceId }
          : {}),
        ...(provider.serviceLabel !== undefined
          ? { serviceLabel: provider.serviceLabel }
          : existingProvider?.serviceLabel !== undefined
          ? { serviceLabel: existingProvider.serviceLabel }
          : {}),
      })
    }

    for (const model of meshCatalog.models) {
      const providerId = model.ref.providerId
      const id = model.ref.modelId
      const key = `${providerId}\0${id}`
      const existing = modelMap.get(key)
      const providerEntry = providerMap.get(providerId)
      const runtimeId = existing?.runtimeId ?? providerEntry?.runtimeId
      const supportsFast = existing?.supportsFast ?? (model.features?.includes('fast') ? true : undefined)
      modelMap.set(key, {
        id,
        providerId,
        ...(existing?.displayName !== undefined
          ? { displayName: existing.displayName }
          : model.label
          ? { displayName: model.label }
          : {}),
        ...(runtimeId !== undefined ? { runtimeId } : {}),
        ...(existing?.effortLevels !== undefined ? { effortLevels: existing.effortLevels } : {}),
        ...(supportsFast !== undefined ? { supportsFast } : {}),
      })
    }
  }

  return {
    runtimes: [...runtimeMap.values()] as readonly MeshChannelConversationCatalogRuntime[],
    providers: [...providerMap.values()] as readonly MeshChannelConversationCatalogProvider[],
    models: [...modelMap.values()] as readonly MeshChannelConversationCatalogModel[],
  }
}

export async function getLocalMeshChannelConversationSettings(
  ctx: LocalMeshChannelSettingsContext,
  conversationId: string,
  query: { readonly kind?: MeshChannelConversationKind } = {},
): Promise<MeshChannelConversationSettingsResponse> {
  const catalog = await buildConversationSettingsCatalog(ctx.consumer, ctx.taskBridge)
  const store = ctx.consumer?.continuation?.conversationStore?.()
  if (!store) {
    return {
      ok: true,
      nodeId: ctx.nodeId,
      connectionToken: ctx.connectionToken,
      conversationId,
      binding: { bound: false },
      task: { effective: {}, override: {}, defaults: {} },
      continuation: {
        effective: { enabled: false, thresholdRatio: 0.9 },
        override: {},
        defaults: { enabled: false, thresholdRatio: 0.9 },
      },
      policy: {
        effective: {
          autoReply: false,
          replyMode: 'agent',
          dispatchMode: 'direct',
          wakePrefixes: [],
          groupReception: 'mentions',
        },
        override: {},
      },
      catalog,
    }
  }

  const state = store.snapshot()
  const scopeKey = {
    adapterId: ctx.ref.adapterId,
    accountId: ctx.ref.accountId,
    tenantId: ctx.ref.tenantId,
    conversationId,
  }
  const activeBinding = findActiveBinding(state, ctx.ref, conversationId, query.kind)
  const effectiveKind = query.kind ?? activeBinding?.channel.kind ?? 'group'
  const syntheticEvent: ChannelEventRef = {
    ...scopeKey,
    kind: effectiveKind,
    threadId: conversationId,
    semantics: 'conversation',
    eventId: 'settings',
  }

  let globalRuntime: ChannelTaskPatch['runtime']
  try {
    globalRuntime = await ctx.consumer?.taskSettings?.defaultRuntime()
  } catch {
    globalRuntime = undefined
  }

  const taskDefaults: MeshChannelConversationTaskValues = {
    ...(globalRuntime !== undefined ? { runtime: globalRuntime } : {}),
    ...state.taskConfig.defaults,
  }
  const exactTaskScope = state.taskConfig.scopes.find(
    rule =>
      channelSameScope(rule, scopeKey)
      && rule.kinds === undefined
      && rule.userIds === undefined
      && rule.userGroupIds === undefined,
  )
  const taskOverride: MeshChannelConversationTaskValues = exactTaskScope ? { ...exactTaskScope.settings } : {}

  let scopedTask: ChannelTaskPatch
  try {
    scopedTask = channelTaskDefaults(state.taskConfig, state.policy, syntheticEvent, globalRuntime)
  } catch {
    scopedTask = { ...taskDefaults, ...taskOverride } as ChannelTaskPatch
  }

  let sessionBaseline: ChannelTaskPatch = {}
  if (activeBinding) {
    const liveTaskSetting = state.taskSettings[activeBinding.sessionId]
    const liveValues = liveTaskSetting?.pending ?? liveTaskSetting?.settings
    const ext = state.externalSessions?.[activeBinding.sessionId]
    sessionBaseline = {
      ...(ext?.runtime !== undefined ? { runtime: ext.runtime } : {}),
      ...(ext?.providerId !== undefined ? { providerId: ext.providerId } : {}),
      ...(ext?.model !== undefined ? { model: ext.model } : {}),
      ...(ext?.effort !== undefined ? { effort: ext.effort } : {}),
      ...(liveValues ?? {}),
    }
  }

  const runtimeSwitchedByOverride = taskOverride.runtime !== undefined
    && sessionBaseline.runtime !== undefined
    && taskOverride.runtime !== sessionBaseline.runtime
  const taskEffective: MeshChannelConversationTaskValues = runtimeSwitchedByOverride
    ? { ...scopedTask, ...taskOverride }
    : { ...taskDefaults, ...sessionBaseline, ...scopedTask, ...taskOverride }

  const continuation = effectiveConversationContinuation(state, scopeKey, activeBinding?.sessionId)

  const autoReplyScopeOverride = findConversationAutoReplyScope(state, scopeKey)
  const replyScopeRule = state.policy.replyModes.find(
    rule => channelSameScope(rule, scopeKey) && rule.kinds === undefined,
  )
  const dispatchScopeRule = (state.policy.dispatchModes ?? []).find(
    rule => channelSameScope(rule, scopeKey) && rule.kinds === undefined,
  )
  const wakeScopeRule = state.policy.wakePrefixes.find(item => channelSameScope(item, scopeKey))

  const overrideAutoReply = autoReplyScopeOverride !== undefined
    ? autoReplyScopeOverride
    : activeBinding && activeBinding.autoReply !== state.policy.autoReply
    ? activeBinding.autoReply
    : undefined
  const overrideReplyMode = replyScopeRule?.mode ?? activeBinding?.replyMode
  const overrideDispatchMode = dispatchScopeRule?.mode ?? activeBinding?.role
  const overrideWakePrefixes = wakeScopeRule ? [...wakeScopeRule.prefixes] : undefined

  const effectiveAutoReply = activeBinding
    ? activeBinding.autoReply
    : (autoReplyScopeOverride ?? state.policy.autoReply)
  const effectiveReplyMode = channelReplyDefaults(state.policy, syntheticEvent, activeBinding).mode
  const effectiveDispatchMode = activeBinding?.role ?? resolveChannelDispatchMode(state.policy, syntheticEvent)
  const effectiveWakePrefixes = resolveEffectiveWakePrefixes(state.policy, syntheticEvent)

  const policyOverride: MeshChannelConversationPolicyOverride = {
    ...(overrideAutoReply !== undefined ? { autoReply: overrideAutoReply } : {}),
    ...(overrideReplyMode !== undefined ? { replyMode: overrideReplyMode } : {}),
    ...(overrideDispatchMode !== undefined ? { dispatchMode: overrideDispatchMode } : {}),
    ...(overrideWakePrefixes !== undefined ? { wakePrefixes: overrideWakePrefixes } : {}),
  }
  const policyEffective: MeshChannelConversationPolicyEffective = {
    autoReply: effectiveAutoReply,
    replyMode: effectiveReplyMode,
    dispatchMode: effectiveDispatchMode,
    wakePrefixes: effectiveWakePrefixes,
    groupReception: state.policy.groupReception,
  }

  return {
    ok: true,
    nodeId: ctx.nodeId,
    connectionToken: ctx.connectionToken,
    conversationId,
    binding: activeBinding
      ? {
        bound: true,
        bindingId: activeBinding.id,
        sessionId: activeBinding.sessionId,
        mode: activeBinding.mode,
        autoReply: activeBinding.autoReply,
        ...(activeBinding.replyMode !== undefined ? { replyMode: activeBinding.replyMode } : {}),
        ...(activeBinding.replyFallbackMode !== undefined
          ? { replyFallbackMode: activeBinding.replyFallbackMode }
          : {}),
        ...(activeBinding.role !== undefined ? { role: activeBinding.role } : {}),
      }
      : { bound: false },
    task: {
      effective: taskEffective,
      override: taskOverride,
      defaults: taskDefaults,
    },
    continuation,
    policy: {
      effective: policyEffective,
      override: policyOverride,
    },
    catalog,
  }
}

export async function patchLocalMeshChannelConversationSettings(
  ctx: LocalMeshChannelSettingsContext,
  conversationId: string,
  patch: MeshChannelConversationSettingsPatchRequest,
): Promise<MeshChannelConversationSettingsResponse> {
  const store = ctx.consumer?.continuation?.conversationStore?.()
  if (!store) {
    return {
      ok: false,
      code: 'CHANNEL_UNAVAILABLE',
      error: 'Channel conversation store is not available',
    }
  }

  const scopeKey = {
    adapterId: ctx.ref.adapterId,
    accountId: ctx.ref.accountId,
    tenantId: ctx.ref.tenantId,
    conversationId,
  }
  const canonicalTaskScopeId = `conv:${ctx.ref.adapterId}:${ctx.ref.accountId}:${ctx.ref.tenantId}:${conversationId}`

  let activeSessionId: string | undefined
  let currentTaskSettingsRevision = 0

  try {
    const mutationResult = await store.mutate(state => {
      const activeBinding = findActiveBinding(state, ctx.ref, conversationId, patch.kind)

      // 1. Task conversation scope override
      if (patch.task !== undefined) {
        const existingIndex = state.taskConfig.scopes.findIndex(
          rule =>
            channelSameScope(rule, scopeKey)
            && rule.kinds === undefined
            && rule.userIds === undefined
            && rule.userGroupIds === undefined,
        )
        const existingRule = existingIndex >= 0 ? state.taskConfig.scopes[existingIndex] : undefined
        const nextRaw: Record<string, unknown> = existingRule ? { ...existingRule.settings } : {}
        for (const field of TASK_PATCH_FIELDS) {
          const incoming = patch.task[field]
          if (incoming === undefined) continue
          if (incoming === null) delete nextRaw[field]
          else nextRaw[field] = incoming
        }
        const nextSettings = parseChannelTaskPatch(nextRaw)
        const otherScopes = state.taskConfig.scopes.filter((_, idx) => idx !== existingIndex)
        const nextScopes: ChannelTaskDefault[] = Object.keys(nextSettings).length > 0
          ? [
            ...otherScopes,
            {
              id: existingRule?.id ?? canonicalTaskScopeId,
              ...scopeKey,
              settings: nextSettings,
            },
          ]
          : otherScopes
        state.taskConfig = {
          ...state.taskConfig,
          scopes: nextScopes,
        }
        state.taskConfigRevision += 1
      }

      // 2. Continuation conversation scope override + live bound session sync
      if (patch.continuation !== undefined) {
        upsertConversationContinuationScope(state, scopeKey, patch.continuation)
        if (activeBinding) {
          const entry = state.continuations[activeBinding.sessionId] ??= {}
          if (!entry.intent) {
            const nextLiveRaw: Record<string, unknown> = { ...(entry.livePolicy?.overrides ?? {}) }
            if (patch.continuation.enabled === null) delete nextLiveRaw.enabled
            else if (patch.continuation.enabled !== undefined) nextLiveRaw.enabled = patch.continuation.enabled
            if (patch.continuation.thresholdRatio === null) delete nextLiveRaw.thresholdRatio
            else if (patch.continuation.thresholdRatio !== undefined) {
              nextLiveRaw.thresholdRatio = patch.continuation.thresholdRatio
            }
            if (Object.keys(nextLiveRaw).length > 0) {
              entry.livePolicy = parseLivePolicy({
                revision: (entry.livePolicy?.revision ?? 0) + 1,
                overrides: nextLiveRaw,
              })
            } else if (entry.livePolicy !== undefined) {
              delete entry.livePolicy
            }
            if (
              entry.policy !== undefined
              && typeof patch.continuation.reserveTokens === 'number'
              && patch.continuation.reserveTokens > 0
            ) {
              entry.policy = { ...entry.policy, reserveTokens: patch.continuation.reserveTokens }
            }
          }
          if (
            entry.livePolicy === undefined
            && entry.policy === undefined
            && entry.checkpoint === undefined
            && entry.intent === undefined
          ) {
            delete state.continuations[activeBinding.sessionId]
          }
        }
      }

      // 3. Policy conversation scopes + active binding atomic sync
      if (patch.policy !== undefined) {
        let nextPolicy: ChannelConversationPolicy = state.policy
        let policyChanged = false
        let nextBinding: ChannelChatBinding | undefined = activeBinding ? { ...activeBinding } : undefined

        if (patch.policy.autoReply !== undefined) {
          upsertConversationAutoReplyScope(state, scopeKey, patch.policy.autoReply)
          if (nextBinding) {
            nextBinding = {
              ...nextBinding,
              autoReply: patch.policy.autoReply === null ? state.policy.autoReply : patch.policy.autoReply,
            }
          }
        }

        if (patch.policy.replyMode !== undefined) {
          const priorRule = nextPolicy.replyModes.find(
            rule => channelSameScope(rule, scopeKey) && rule.kinds === undefined,
          )
          const remainingReplyModes = nextPolicy.replyModes.filter(
            rule => !(channelSameScope(rule, scopeKey) && rule.kinds === undefined),
          )
          const updatedReplyModes: ChannelReplyRule[] = patch.policy.replyMode === null
            ? remainingReplyModes
            : [
              ...remainingReplyModes,
              {
                ...scopeKey,
                mode: patch.policy.replyMode,
                ...(priorRule?.fallbackMode !== undefined ? { fallbackMode: priorRule.fallbackMode } : {}),
              },
            ]
          nextPolicy = { ...nextPolicy, replyModes: updatedReplyModes }
          policyChanged = true
          if (nextBinding) {
            if (patch.policy.replyMode === null) {
              const { replyMode: _removed, ...rest } = nextBinding
              nextBinding = rest
            } else {
              nextBinding = { ...nextBinding, replyMode: patch.policy.replyMode }
            }
          }
        }

        if (patch.policy.dispatchMode !== undefined) {
          const remainingDispatchModes = (nextPolicy.dispatchModes ?? []).filter(
            rule => !(channelSameScope(rule, scopeKey) && rule.kinds === undefined),
          )
          const updatedDispatchModes: ChannelDispatchModeRule[] = patch.policy.dispatchMode === null
            ? remainingDispatchModes
            : [...remainingDispatchModes, { ...scopeKey, mode: patch.policy.dispatchMode }]
          if (updatedDispatchModes.length > 0) {
            nextPolicy = { ...nextPolicy, dispatchModes: updatedDispatchModes }
          } else {
            const { dispatchModes: _removed, ...restPolicy } = nextPolicy
            nextPolicy = restPolicy
          }
          policyChanged = true
          if (nextBinding) {
            if (patch.policy.dispatchMode === null) {
              const { role: _removed, ...rest } = nextBinding
              nextBinding = rest
            } else {
              nextBinding = { ...nextBinding, role: patch.policy.dispatchMode }
            }
          }
        }

        if (patch.policy.wakePrefixes !== undefined) {
          const remainingWake = nextPolicy.wakePrefixes.filter(item => !channelSameScope(item, scopeKey))
          const updatedWake = patch.policy.wakePrefixes === null || patch.policy.wakePrefixes.length === 0
            ? remainingWake
            : [...remainingWake, { ...scopeKey, prefixes: [...patch.policy.wakePrefixes] }]
          nextPolicy = { ...nextPolicy, wakePrefixes: updatedWake }
          policyChanged = true
        }

        if (policyChanged) {
          state.policy = parseChannelConversationPolicy(nextPolicy)
          state.policyRevision += 1
        }
        if (nextBinding) {
          state.bindings[nextBinding.id] = nextBinding
        }
      }

      return {
        sessionId: activeBinding?.sessionId,
        taskSettingsRevision: activeBinding ? (state.taskSettings[activeBinding.sessionId]?.revision ?? 0) : 0,
      }
    })
    activeSessionId = mutationResult.sessionId
    currentTaskSettingsRevision = mutationResult.taskSettingsRevision
  } catch (error) {
    const code = error instanceof Error && /^[A-Z0-9_]{3,80}$/u.test(error.message)
      ? error.message
      : 'INVALID_REQUEST'
    return {
      ok: false,
      code,
      error: error instanceof Error ? error.message : 'Failed to update conversation settings',
    }
  }

  if (patch.continuation !== undefined) {
    ctx.consumer?.continuation?.syncLiveThreshold?.()
  }

  if (activeSessionId && patch.task !== undefined && ctx.consumer?.taskSettings) {
    const livePatch: Record<string, string | boolean> = {}
    for (const field of TASK_PATCH_FIELDS) {
      const value = patch.task[field]
      if (value !== undefined && value !== null) {
        livePatch[field] = value
      }
    }
    if (Object.keys(livePatch).length > 0) {
      try {
        await ctx.consumer.taskSettings.call('task-settings-set', {
          sessionId: activeSessionId,
          settings: livePatch,
          expectedRevision: currentTaskSettingsRevision,
        })
        void ctx.consumer.taskSettings.pump().catch(() => undefined)
      } catch (error) {
        const message = error instanceof Error ? error.message : ''
        if (!BENIGN_LIVE_TASK_SYNC_ERRORS.has(message)) {
          // Do not fail already-persisted scope update when live session cannot adopt immediately.
        }
      }
    }
  }

  return await getLocalMeshChannelConversationSettings(
    ctx,
    conversationId,
    patch.kind !== undefined ? { kind: patch.kind } : {},
  )
}
