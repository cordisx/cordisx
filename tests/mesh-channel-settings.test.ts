import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChannelEventRef, ChannelTenantRef, ChannelTransportActivity } from '@cordisx/channel-runtime'
import type { ManagerPrincipal } from '../packages/cli/src/cli/manager-auth-principal.js'
import { ChannelConversationStore } from '../packages/cli/src/launcher/channel-conversation-store.js'
import type { ChannelConversationConsumer } from '../packages/cli/src/launcher/channel-conversation-consumer.js'
import {
  effectiveConversationContinuation,
  findSessionContinuationScope,
  upsertConversationContinuationScope,
} from '../packages/cli/src/launcher/channel-continuation-scopes.js'
import { effectiveLivePolicy } from '../packages/cli/src/launcher/channel-live-policy.js'
import { ChannelLiveThreshold } from '../packages/cli/src/launcher/channel-live-threshold.js'
import {
  ChannelSenderDirectory,
  extractFeishuUserAvatarUrl,
} from '../packages/cli/src/launcher/channel-sender-directory.js'
import { ChannelConversationDisplayStore } from '../packages/cli/src/launcher/channel-conversation-display-store.js'
import type { ContextObservations } from '../packages/cli/src/launcher/context-observations.js'
import type {
  MeshChannelConversationSettingsData,
  MeshChannelMessagesResponse,
  MeshLocalTaskBridge,
} from '../packages/cli/src/mesh/index.js'
import { callMeshChatApi, makeValidAvatar, pairNodes, startChatNode } from './helpers/mesh-channel-chat-harness.js'

const cleanupQueue: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanupQueue.length > 0) {
    const fn = cleanupQueue.pop()!
    await fn().catch(() => undefined)
  }
})

async function createTempStore(cleanup: Array<() => Promise<void>>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-conv-settings-'))
  const file = path.join(dir, 'channel-conversations.json')
  const store = await ChannelConversationStore.open(file)
  cleanup.push(async () => {
    await store.close().catch(() => undefined)
    await rm(dir, { recursive: true, force: true })
  })
  return { dir, file, store }
}

function createRealStoreConsumerStub(input: {
  readonly store: ChannelConversationStore
  readonly onTaskSettingsSet?: (args: Record<string, unknown>) => Promise<unknown>
  readonly onModelList?: () => Promise<unknown>
  readonly defaultRuntime?: 'codex' | 'claude-code' | 'agy' | 'dsh'
  readonly onSyncLiveThreshold?: () => void
}): ChannelConversationConsumer {
  const taskSettings = {
    defaultRuntime: async () => input.defaultRuntime ?? 'codex',
    call: async (operation: string, args: Record<string, unknown>) => {
      if (operation === 'model-list') {
        if (input.onModelList) return await input.onModelList()
        return {
          status: 'ok',
          runtimes: [
            {
              id: 'codex',
              status: 'ok',
              providers: [
                {
                  providerId: 'openai-codex',
                  displayName: 'OpenAI Codex',
                  models: [
                    {
                      id: 'gpt-5.4',
                      displayName: 'GPT-5.4',
                      supportsFastMode: true,
                      reasoningCapabilities: { efforts: ['low', 'medium', 'high'] },
                    },
                  ],
                },
              ],
            },
            {
              id: 'claude-code',
              status: 'ok',
              providers: [
                {
                  providerId: 'anthropic',
                  displayName: 'Anthropic',
                  models: [
                    {
                      id: 'claude-sonnet-4-5',
                      displayName: 'Claude Sonnet 4.5',
                      supportsFastMode: false,
                    },
                  ],
                },
              ],
            },
            { id: 'agy', status: 'unavailable', providers: [] },
            { id: 'dsh', status: 'unavailable', providers: [] },
          ],
        }
      }
      if (operation === 'task-settings-set') {
        if (input.onTaskSettingsSet) return await input.onTaskSettingsSet(args)
        const sessionId = String(args.sessionId)
        const patch = (args.settings ?? {}) as Record<string, unknown>
        await input.store.mutate(state => {
          const prev = state.taskSettings[sessionId]
          const nextSettings = { ...(prev?.settings ?? {}), ...patch }
          state.taskSettings[sessionId] = {
            revision: (prev?.revision ?? 0) + 1,
            settings: nextSettings,
            pending: nextSettings,
            application: 'saved',
          }
        })
        return { status: 'ok' }
      }
      return { status: 'ok' }
    },
    pump: async () => {},
  }
  return {
    taskSettings,
    continuation: {
      conversationStore: () => input.store,
      syncLiveThreshold: () => input.onSyncLiveThreshold?.(),
    },
    managementReadback: () => ({
      revision: input.store.snapshot().revision,
      bindings: Object.values(input.store.snapshot().bindings),
      externalSessions: input.store.snapshot().externalSessions ?? {},
      senders: [],
      deliveries: [],
    }),
    bindingLabels: async () => [],
  } as unknown as ChannelConversationConsumer
}

describe('ChannelConversationStore continuationScopes & effective policy', () => {
  it('persists conversation-scoped continuation overrides across reload and honors precedence + rollover', async () => {
    const { file, store } = await createTempStore(cleanupQueue)
    const scope = {
      adapterId: 'feishu',
      accountId: 'cli_bot_1',
      tenantId: 'tenant_1',
      conversationId: 'oc_group_1',
    }

    await store.mutate(state => {
      upsertConversationContinuationScope(state, scope, {
        enabled: true,
        thresholdRatio: 0.75,
        reserveTokens: 12_000,
      })
    })
    await store.close()

    const reloaded = await ChannelConversationStore.open(file)
    cleanupQueue.push(async () => {
      await reloaded.close().catch(() => undefined)
    })

    // Unbound conversation resolves conversation-scoped override over profile defaults.
    const unbound = effectiveConversationContinuation(reloaded.snapshot(), scope)
    expect(unbound.defaults).toEqual({ enabled: false, thresholdRatio: 0.9 })
    expect(unbound.override).toEqual({ enabled: true, thresholdRatio: 0.75, reserveTokens: 12_000 })
    expect(unbound.effective).toEqual({ enabled: true, thresholdRatio: 0.75, reserveTokens: 12_000 })

    // Bind session A without explicit per-session livePolicy -> inherits conversation scope!
    await reloaded.mutate(state => {
      state.bindings['binding:1'] = {
        id: 'binding:1',
        channel: { ...scope, kind: 'group', threadId: scope.conversationId, semantics: 'conversation' },
        sessionId: 'session-A',
        hostId: 'local',
        profileId: 'default',
        createdAt: '2026-12-18T10:00:00.000Z',
        fromSequence: 1,
        mode: 'deliver',
        autoReply: true,
        state: 'active',
      }
    })
    const inherited = effectiveLivePolicy(
      reloaded.snapshot().continuationDefaults,
      reloaded.snapshot().continuations['session-A'],
      findSessionContinuationScope(reloaded.snapshot(), 'session-A'),
    )
    expect(inherited.policy).toEqual({ enabled: true, thresholdRatio: 0.75 })

    // Explicit per-session livePolicy still wins over conversation scope when set.
    await reloaded.mutate(state => {
      state.continuations['session-A'] = {
        livePolicy: { revision: 1, overrides: { thresholdRatio: 0.88 } },
      }
    })
    const explicitWins = effectiveLivePolicy(
      reloaded.snapshot().continuationDefaults,
      reloaded.snapshot().continuations['session-A'],
      findSessionContinuationScope(reloaded.snapshot(), 'session-A'),
    )
    expect(explicitWins.policy).toEqual({ enabled: true, thresholdRatio: 0.88 })

    // Roll over binding to fresh session-B -> inherits conversation scope automatically!
    await reloaded.mutate(state => {
      state.bindings['binding:1'] = { ...state.bindings['binding:1']!, sessionId: 'session-B' }
    })
    const rolled = effectiveConversationContinuation(reloaded.snapshot(), scope, 'session-B')
    expect(rolled.effective).toEqual({ enabled: true, thresholdRatio: 0.75, reserveTokens: 12_000 })

    // ChannelLiveThreshold arms watch using conversation-scoped override even without per-session livePolicy.
    const watched: Array<{ sessionId: string; ratio: number }> = []
    const fakeObservations = {
      onSession: () => () => {},
      watch: (sessionId: string, ratio: number) => {
        watched.push({ sessionId, ratio })
        return { unsubscribe: async () => {}, closed: new Promise<void>(() => {}) }
      },
      read: () => undefined,
    } as unknown as ContextObservations
    const threshold = new ChannelLiveThreshold(reloaded, fakeObservations, async () => {})
    threshold.sync()
    expect(watched).toEqual([{ sessionId: 'session-B', ratio: 0.75 }])
    threshold.dispose()

    // Invalid thresholdRatio and reserveTokens are rejected.
    await expect(
      reloaded.mutate(state => {
        upsertConversationContinuationScope(state, scope, { thresholdRatio: 0.96 })
      }),
    ).rejects.toThrow('INVALID_CONTINUATION_POLICY')
    await expect(
      reloaded.mutate(state => {
        upsertConversationContinuationScope(state, scope, { reserveTokens: -5 })
      }),
    ).rejects.toThrow('INVALID_CONTINUATION_POLICY')
  })
})

describe('Mesh Channel Conversation Settings API (Local + Remote Proxy)', () => {
  it('supports GET and PATCH for unbound and bound conversations, validation, null clears, live sync, and catalog fallback', async () => {
    const ref: ChannelTenantRef = { adapterId: 'feishu', accountId: 'cli_settings_bot', tenantId: 'tenant_settings' }
    const { store } = await createTempStore(cleanupQueue)
    const liveTaskSyncCalls: Array<Record<string, unknown>> = []
    let thresholdSyncCount = 0

    await store.mutate(state => {
      state.taskConfig = {
        defaults: { runtime: 'codex', providerId: 'openai-codex', model: 'gpt-5.4', effort: 'medium' },
        scopes: [],
        permissions: [],
      }
      state.bindings['binding:bound-chat'] = {
        id: 'binding:bound-chat',
        channel: {
          ...ref,
          conversationId: 'oc_group_bound',
          kind: 'group',
          threadId: 'oc_group_bound',
          semantics: 'conversation',
        },
        sessionId: 'session-bound-1',
        hostId: 'local',
        profileId: 'default',
        createdAt: '2026-12-18T09:00:00.000Z',
        fromSequence: 1,
        mode: 'deliver',
        autoReply: true,
        state: 'active',
      }
      state.continuations['session-bound-1'] = {
        policy: { enabled: true, threshold: 0.9, reserveTokens: 4_000, maxAgeMs: 60_000 },
      }
    })

    const taskBridge = {
      providerStatuses: () => [
        { providerId: 'dsh-local', displayName: 'DSH Local', state: 'ready' },
      ],
      listModels: async () => ({
        ok: true,
        value: {
          contract: 'cordisx.platform-model-page/v1',
          schemaVersion: 1,
          providerIds: ['dsh-local'],
          models: [
            {
              contract: 'cordisx.platform-model/v1',
              schemaVersion: 1,
              ref: { providerId: 'dsh-local', modelId: 'dsh-pro' },
              hostId: 'local',
              label: 'DSH Pro',
              features: ['fast'],
            },
          ],
        },
      }),
      listTasks: async () => ({
        ok: true,
        value: { contract: 'cordisx.platform-session-page/v1', schemaVersion: 1, sessions: [] },
      }),
    } as unknown as MeshLocalTaskBridge

    const consumer = createRealStoreConsumerStub({
      store,
      onSyncLiveThreshold: () => {
        thresholdSyncCount += 1
      },
      onTaskSettingsSet: async args => {
        liveTaskSyncCalls.push(args)
        const sessionId = String(args.sessionId)
        const patch = (args.settings ?? {}) as Record<string, unknown>
        await store.mutate(state => {
          const prev = state.taskSettings[sessionId]
          const next = { ...(prev?.settings ?? {}), ...patch }
          state.taskSettings[sessionId] = {
            revision: (prev?.revision ?? 0) + 1,
            settings: next,
            pending: next,
            application: 'saved',
          }
        })
        return { status: 'ok' }
      },
    })

    const node = await startChatNode(cleanupQueue, {
      displayName: 'Settings Local',
      ref,
      consumerOverride: consumer,
      taskBridge,
    })

    // 1. GET unbound conversation settings (using 'local' alias)
    const unboundGet = await callMeshChatApi({
      service: node.service,
      method: 'GET',
      pathname:
        `/api/mesh/nodes/local/channels/connections/${node.connectionToken}/conversations/oc_group_unbound/settings`,
    })
    expect(unboundGet.handled).toBe(true)
    expect(unboundGet.status).toBe(200)
    const unboundBody = unboundGet.body as unknown as { ok: true } & MeshChannelConversationSettingsData
    expect(unboundBody.ok).toBe(true)
    expect(unboundBody.nodeId).toBe(node.nodeId)
    expect(unboundBody.connectionToken).toBe(node.connectionToken)
    expect(unboundBody.conversationId).toBe('oc_group_unbound')
    expect(unboundBody.binding).toEqual({ bound: false })
    expect(unboundBody.task.defaults).toMatchObject({
      runtime: 'codex',
      providerId: 'openai-codex',
      model: 'gpt-5.4',
      effort: 'medium',
    })
    expect(unboundBody.task.override).toEqual({})
    expect(unboundBody.continuation.effective).toEqual({ enabled: false, thresholdRatio: 0.9 })
    expect(unboundBody.catalog.runtimes.find(r => r.id === 'codex')?.available).toBe(true)
    expect(unboundBody.catalog.runtimes.find(r => r.id === 'claude-code')?.available).toBe(true)
    expect(unboundBody.catalog.providers.some(p => p.providerId === 'openai-codex')).toBe(true)
    expect(unboundBody.catalog.providers.some(p => p.providerId === 'dsh-local')).toBe(true)
    expect(unboundBody.catalog.models.find(m => m.id === 'gpt-5.4')).toMatchObject({
      providerId: 'openai-codex',
      effortLevels: ['low', 'medium', 'high'],
      supportsFast: true,
    })
    expect(unboundBody.catalog.models.find(m => m.id === 'dsh-pro')).toMatchObject({
      providerId: 'dsh-local',
      displayName: 'DSH Pro',
      supportsFast: true,
    })

    // 2. PATCH unbound conversation settings
    const unboundPatch = await callMeshChatApi({
      service: node.service,
      method: 'PATCH',
      pathname:
        `/api/mesh/nodes/local/channels/connections/${node.connectionToken}/conversations/oc_group_unbound/settings`,
      body: {
        task: {
          runtime: 'claude-code',
          providerId: 'anthropic',
          model: 'claude-sonnet-4-5',
          effort: 'high',
          fast: true,
        },
        continuation: { enabled: true, thresholdRatio: 0.8, reserveTokens: 16_000 },
        policy: { autoReply: true, replyMode: 'thread', dispatchMode: 'coordinator', wakePrefixes: ['!ai', '/bot'] },
      },
    })
    expect(unboundPatch.status).toBe(200)
    const patchedUnbound = unboundPatch.body as unknown as { ok: true } & MeshChannelConversationSettingsData
    expect(patchedUnbound.task.override).toEqual({
      runtime: 'claude-code',
      providerId: 'anthropic',
      model: 'claude-sonnet-4-5',
      effort: 'high',
      fast: true,
    })
    expect(patchedUnbound.task.effective).toMatchObject({
      runtime: 'claude-code',
      providerId: 'anthropic',
      model: 'claude-sonnet-4-5',
      effort: 'high',
      fast: true,
    })
    expect(patchedUnbound.continuation.override).toEqual({
      enabled: true,
      thresholdRatio: 0.8,
      reserveTokens: 16_000,
    })
    expect(patchedUnbound.continuation.effective).toEqual({
      enabled: true,
      thresholdRatio: 0.8,
      reserveTokens: 16_000,
    })
    expect(patchedUnbound.policy.override).toEqual({
      autoReply: true,
      replyMode: 'thread',
      dispatchMode: 'coordinator',
      wakePrefixes: ['!ai', '/bot'],
    })
    expect(patchedUnbound.policy.effective).toMatchObject({
      autoReply: true,
      replyMode: 'thread',
      dispatchMode: 'coordinator',
      wakePrefixes: ['!ai', '/bot'],
      groupReception: 'mentions',
    })

    // 3. Clear overrides with null -> reverts cleanly to defaults
    const clearPatch = await callMeshChatApi({
      service: node.service,
      method: 'PATCH',
      pathname:
        `/api/mesh/nodes/local/channels/connections/${node.connectionToken}/conversations/oc_group_unbound/settings`,
      body: {
        task: { runtime: null, providerId: null, model: null, effort: null, fast: null },
        continuation: { enabled: null, thresholdRatio: null, reserveTokens: null },
        policy: { autoReply: null, replyMode: null, dispatchMode: null, wakePrefixes: null },
      },
    })
    expect(clearPatch.status).toBe(200)
    const cleared = clearPatch.body as unknown as { ok: true } & MeshChannelConversationSettingsData
    expect(cleared.task.override).toEqual({})
    expect(cleared.task.effective).toMatchObject({ runtime: 'codex', model: 'gpt-5.4' })
    expect(cleared.continuation.override).toEqual({})
    expect(cleared.continuation.effective).toEqual({ enabled: false, thresholdRatio: 0.9 })
    expect(cleared.policy.override).toEqual({})
    expect(cleared.policy.effective).toMatchObject({
      autoReply: false,
      replyMode: 'agent',
      dispatchMode: 'direct',
      wakePrefixes: [],
    })

    // 4. PATCH bound conversation -> syncs live taskSettings, continuations.livePolicy, idle reserveTokens, and active binding
    const boundPatch = await callMeshChatApi({
      service: node.service,
      method: 'PATCH',
      pathname:
        `/api/mesh/nodes/${node.nodeId}/channels/connections/${node.connectionToken}/conversations/oc_group_bound/settings`,
      body: {
        task: { model: 'gpt-5.4', effort: 'high' },
        continuation: { enabled: true, thresholdRatio: 0.72, reserveTokens: 8_000 },
        policy: { autoReply: false, replyMode: 'reply', dispatchMode: 'coordinator', wakePrefixes: ['#dev'] },
      },
    })
    expect(boundPatch.status).toBe(200)
    const boundBody = boundPatch.body as unknown as { ok: true } & MeshChannelConversationSettingsData
    expect(boundBody.binding).toMatchObject({
      bound: true,
      bindingId: 'binding:bound-chat',
      sessionId: 'session-bound-1',
      autoReply: false,
      replyMode: 'reply',
      role: 'coordinator',
    })
    expect(liveTaskSyncCalls).toHaveLength(1)
    expect(liveTaskSyncCalls[0]).toMatchObject({
      sessionId: 'session-bound-1',
      settings: { model: 'gpt-5.4', effort: 'high' },
      expectedRevision: 0,
    })
    expect(thresholdSyncCount).toBeGreaterThanOrEqual(1)
    const snap = store.snapshot()
    expect(snap.continuations['session-bound-1']?.livePolicy?.overrides).toEqual({
      enabled: true,
      thresholdRatio: 0.72,
    })
    expect(snap.continuations['session-bound-1']?.policy?.reserveTokens).toBe(8_000)

    // 5. Validation returns 400 on invalid thresholdRatio / reserveTokens / runtime / empty payload
    for (
      const badBody of [
        { continuation: { thresholdRatio: 0 } },
        { continuation: { thresholdRatio: 0.96 } },
        { continuation: { reserveTokens: -1 } },
        { continuation: { reserveTokens: 1.5 } },
        { task: { runtime: 'unknown-rt' } },
        { policy: { dispatchMode: 'invalid' } },
        {},
      ]
    ) {
      const badRes = await callMeshChatApi({
        service: node.service,
        method: 'PATCH',
        pathname:
          `/api/mesh/nodes/local/channels/connections/${node.connectionToken}/conversations/oc_group_bound/settings`,
        body: badBody,
      })
      expect(badRes.status).toBe(400)
      expect(badRes.body.ok).toBe(false)
    }

    // 6. RBAC: guest blocked on GET & PATCH; non-admin viewer allowed GET but blocked on PATCH
    const guestPrincipal: ManagerPrincipal = {
      kind: 'guest',
      shareId: 'share-1',
      role: 'viewer',
      scope: { kind: 'session', providerId: 'codex', remoteSessionId: 's1', allowLiveStream: false },
    }
    const viewerPrincipal: ManagerPrincipal = {
      kind: 'member',
      accountId: 'viewer-1',
      role: 'viewer',
      displayName: 'Viewer',
    }
    expect(
      (await callMeshChatApi({
        service: node.service,
        method: 'GET',
        pathname:
          `/api/mesh/nodes/local/channels/connections/${node.connectionToken}/conversations/oc_group_bound/settings`,
        principal: guestPrincipal,
      })).status,
    ).toBe(403)
    expect(
      (await callMeshChatApi({
        service: node.service,
        method: 'PATCH',
        pathname:
          `/api/mesh/nodes/local/channels/connections/${node.connectionToken}/conversations/oc_group_bound/settings`,
        body: { continuation: { thresholdRatio: 0.85 } },
        principal: guestPrincipal,
      })).status,
    ).toBe(403)
    expect(
      (await callMeshChatApi({
        service: node.service,
        method: 'GET',
        pathname:
          `/api/mesh/nodes/local/channels/connections/${node.connectionToken}/conversations/oc_group_bound/settings`,
        principal: viewerPrincipal,
      })).status,
    ).toBe(200)
    expect(
      (await callMeshChatApi({
        service: node.service,
        method: 'PATCH',
        pathname:
          `/api/mesh/nodes/local/channels/connections/${node.connectionToken}/conversations/oc_group_bound/settings`,
        body: { continuation: { thresholdRatio: 0.85 } },
        principal: viewerPrincipal,
        canManageChannels: false,
      })).status,
    ).toBe(403)
  })

  it('forwards GET and PATCH conversation settings across remote Mesh peers cleanly', async () => {
    const localRef: ChannelTenantRef = { adapterId: 'feishu', accountId: 'cli_local', tenantId: 'tenant_l' }
    const remoteRef: ChannelTenantRef = { adapterId: 'feishu', accountId: 'cli_remote', tenantId: 'tenant_r' }
    const { store: remoteStore } = await createTempStore(cleanupQueue)
    const remoteConsumer = createRealStoreConsumerStub({
      store: remoteStore,
      // Simulate failing model-list to verify safe fallback to [] (never 500).
      onModelList: async () => {
        throw new Error('MODEL_CATALOG_UNAVAILABLE')
      },
    })

    const localNode = await startChatNode(cleanupQueue, {
      displayName: 'Local Mac',
      ref: localRef,
    })
    const remoteNode = await startChatNode(cleanupQueue, {
      displayName: 'Remote Linux',
      ref: remoteRef,
      consumerOverride: remoteConsumer,
    })
    await pairNodes(localNode, remoteNode)

    // GET remote settings via local manager proxy -> forwarded over /mesh/v1/...
    const remoteGet = await callMeshChatApi({
      service: localNode.service,
      method: 'GET',
      pathname:
        `/api/mesh/nodes/${remoteNode.nodeId}/channels/connections/${remoteNode.connectionToken}/conversations/oc_remote_chat/settings`,
    })
    expect(remoteGet.status).toBe(200)
    const initialRemote = remoteGet.body as unknown as { ok: true } & MeshChannelConversationSettingsData
    expect(initialRemote.nodeId).toBe(remoteNode.nodeId)
    expect(initialRemote.conversationId).toBe('oc_remote_chat')
    expect(initialRemote.catalog.providers).toEqual([])
    expect(initialRemote.catalog.models).toEqual([])

    // PATCH remote settings via local manager proxy
    const remotePatch = await callMeshChatApi({
      service: localNode.service,
      method: 'PATCH',
      pathname:
        `/api/mesh/nodes/${remoteNode.nodeId}/channels/connections/${remoteNode.connectionToken}/conversations/oc_remote_chat/settings`,
      body: {
        task: { runtime: 'claude-code', model: 'claude-sonnet-4-5', effort: 'high' },
        continuation: { enabled: true, thresholdRatio: 0.78, reserveTokens: 10_000 },
        policy: { autoReply: true, dispatchMode: 'coordinator', wakePrefixes: ['!remote'] },
      },
    })
    expect(remotePatch.status).toBe(200)
    const updatedRemote = remotePatch.body as unknown as { ok: true } & MeshChannelConversationSettingsData
    expect(updatedRemote.task.override).toEqual({
      runtime: 'claude-code',
      model: 'claude-sonnet-4-5',
      effort: 'high',
    })
    expect(updatedRemote.continuation.effective).toEqual({
      enabled: true,
      thresholdRatio: 0.78,
      reserveTokens: 10_000,
    })
    expect(updatedRemote.policy.override).toMatchObject({
      autoReply: true,
      dispatchMode: 'coordinator',
      wakePrefixes: ['!remote'],
    })

    // Confirm persisted on remote node on subsequent GET
    const remoteReload = await callMeshChatApi({
      service: localNode.service,
      method: 'GET',
      pathname:
        `/api/mesh/nodes/${remoteNode.nodeId}/channels/connections/${remoteNode.connectionToken}/conversations/oc_remote_chat/settings`,
    })
    expect(remoteReload.status).toBe(200)
    expect(
      (remoteReload.body as unknown as MeshChannelConversationSettingsData).continuation.override.thresholdRatio,
    ).toBe(0.78)
  })
})

describe('GET .../messages senderName, senderAvatar, senderRole enrichment & ChannelSenderDirectory avatar capture', () => {
  it('enriches inbound user senderName + senderAvatar and outbound bot senderAvatar with graceful fallback', async () => {
    const ref: ChannelTenantRef = { adapterId: 'feishu', accountId: 'cli_avatar_bot', tenantId: 'tenant_av' }
    const botAvatar = makeValidAvatar()
    const userAvatar = makeValidAvatar()
    const entries: ChannelTransportActivity[] = [
      {
        conversation: { ...ref, conversationId: 'oc_group_alpha', kind: 'group' },
        id: 'inbox:u1',
        direction: 'incoming',
        state: 'received',
        occurredAt: '2026-12-18T08:01:00.000Z',
        text: '请帮我看一下',
        actorId: 'ou_alice_001',
        eventId: 'om_u1',
        externalMessageId: 'om_u1',
      },
      {
        conversation: { ...ref, conversationId: 'oc_group_alpha', kind: 'group' },
        id: 'inbox:u2',
        direction: 'incoming',
        state: 'received',
        occurredAt: '2026-12-18T08:01:30.000Z',
        text: '没有权限拉取头像的用户',
        actorId: 'ou_noscope_002',
        eventId: 'om_u2',
        externalMessageId: 'om_u2',
      },
      {
        conversation: { ...ref, conversationId: 'oc_group_alpha', kind: 'group' },
        id: 'delivery:bot1',
        direction: 'outgoing',
        state: 'sent',
        occurredAt: '2026-12-18T08:02:00.000Z',
        text: '收到，马上处理',
        externalMessageId: 'om_bot_1',
      },
    ]

    const node = await startChatNode(cleanupQueue, {
      displayName: 'Avatar Host',
      ref,
      accountAvatar: botAvatar,
      entries,
      resolveSenderName: async event => (event.actor?.userId === 'ou_alice_001' ? 'Alice Wang' : undefined),
      senderAvatar: async query => {
        if (query.userId === 'ou_alice_001') return userAvatar
        throw new Error('CONTACT_SCOPE_DENIED')
      },
    })

    const res = await callMeshChatApi({
      service: node.service,
      method: 'GET',
      pathname:
        `/api/mesh/nodes/local/channels/connections/${node.connectionToken}/conversations/oc_group_alpha/messages`,
      query: { kind: 'group', source: 'activity' },
    })
    expect(res.status).toBe(200)
    const body = res.body as unknown as MeshChannelMessagesResponse
    expect(body.ok).toBe(true)

    const aliceMsg = body.items.find(m => m.messageId === 'om_u1')
    expect(aliceMsg?.senderName).toBe('Alice Wang')
    expect(aliceMsg?.senderAvatar).toBe(`data:image/png;base64,${userAvatar.data}`)
    expect(aliceMsg?.senderRole).toBe('user')

    // Graceful fallback when contact scope throws: never fails GET, keeps senderRole: 'user', no raw ou_ as senderName.
    const noScopeMsg = body.items.find(m => m.messageId === 'om_u2')
    expect(noScopeMsg?.senderId).toBe('ou_noscope_002')
    expect(noScopeMsg?.senderName).toBeUndefined()
    expect(noScopeMsg?.senderAvatar).toBeUndefined()
    expect(noScopeMsg?.senderRole).toBe('user')

    // Outbound bot message carries bot display name, bot avatar data URL, and senderRole: 'bot'.
    const botMsg = body.items.find(m => m.messageId === 'om_bot_1')
    expect(botMsg?.senderName).toBe('Avatar Host Bot')
    expect(botMsg?.senderAvatar).toBe(`data:image/png;base64,${botAvatar.data}`)
    expect(botMsg?.senderRole).toBe('bot')
  })

  it('captures avatar URLs from contact.v3.user.get and message/member objects in ChannelSenderDirectory', async () => {
    expect(extractFeishuUserAvatarUrl({ avatar: { avatar_240: 'https://cdn.example/240.png' } }))
      .toBe('https://cdn.example/240.png')
    expect(extractFeishuUserAvatarUrl({ avatar: 'https://cdn.example/direct.png' }))
      .toBe('https://cdn.example/direct.png')
    expect(extractFeishuUserAvatarUrl({ avatar_url: 'https://cdn.example/url.png' }))
      .toBe('https://cdn.example/url.png')

    const validAvatar = makeValidAvatar()
    const loadAvatar = vi.fn(async () => validAvatar)
    const display = new ChannelConversationDisplayStore()
    const directory = new ChannelSenderDirectory(display, loadAvatar)
    cleanupQueue.push(async () => {
      directory.clear()
      await display.close()
    })

    const event: ChannelEventRef = {
      adapterId: 'feishu',
      accountId: 'cli_bot',
      tenantId: 'tenant_1',
      conversationId: 'oc_chat_1',
      kind: 'group',
      threadId: 'oc_chat_1',
      semantics: 'conversation',
      eventId: 'om_1',
      messageId: 'om_1',
      actor: { adapterId: 'feishu', accountId: 'cli_bot', tenantId: 'tenant_1', userId: 'ou_member_1' },
    }
    const fakeChannel = {
      rawClient: {
        im: {
          v1: {
            message: {
              get: async () => ({
                code: 0,
                data: {
                  items: [{
                    message_id: 'om_1',
                    chat_id: 'oc_chat_1',
                    sender: {
                      id_type: 'open_id',
                      id: 'ou_member_1',
                      sender_name: '林小飞',
                      avatar: { avatar_240: 'https://p1.feishucdn.com/avatar.png' },
                    },
                  }],
                },
              }),
            },
          },
        },
        contact: { v3: { user: { get: async () => ({ code: 99991672 }) } } },
      },
    }

    const resolvedName = await directory.name(event, fakeChannel as never)
    expect(resolvedName).toBe('林小飞')
    // Allow background avatar fetch microtask to settle
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(loadAvatar).toHaveBeenCalledTimes(1)
    expect(directory.cachedAvatar(event)).toEqual(validAvatar)
  })
})
