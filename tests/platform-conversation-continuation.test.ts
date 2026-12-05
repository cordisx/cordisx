import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CordisXSessionProjection } from '../packages/cli/src/platform-contracts.js'
import {
  CORDISX_PLATFORM_CONTINUATION_DISCLOSURE_CONTRACT_V1,
  CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1,
  CORDISX_PLATFORM_CONTINUATION_REQUEST_CONTRACT_V1,
  CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
  validPlatformContinuationDisclosure,
  validPlatformContinuationPreviewRequest,
  validPlatformContinuationReconcileInput,
  validPlatformContinuationRequest,
  validPlatformContinuationResult,
} from '../packages/cli/src/platform-continuation.js'
import {
  computeSourceVersion,
  PlatformContinuationHistoryReader,
  projectionToNativeTurns,
  summarizeNativeTurns,
} from '../packages/cli/src/launcher/platform-continuation-history.js'
import {
  platformContinuationSessionKey,
  PlatformContinuationStore,
} from '../packages/cli/src/launcher/platform-continuation-store.js'
import {
  type PlatformContinuationBackend,
  PlatformContinuationController,
  type PlatformContinuationHostActor,
  type PlatformContinuationInspectedSource,
  type PlatformContinuationResolvedTarget,
} from '../packages/cli/src/launcher/platform-conversation-continuation.js'

const tempDirs: string[] = []
const stores: PlatformContinuationStore[] = []

afterEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.close()))
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function makeStorePath(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-plat-cont-'))
  tempDirs.push(dir)
  return path.join(dir, 'platform-continuations.json')
}

async function openStore(filePath: string): Promise<PlatformContinuationStore> {
  const store = await PlatformContinuationStore.open(filePath)
  stores.push(store)
  return store
}

const actorA: PlatformContinuationHostActor = {
  actorKey: 'owner:conversations-plugin:default',
  pluginId: 'conversations-plugin',
  profileId: 'default',
}

const actorB: PlatformContinuationHostActor = {
  actorKey: 'owner:other-plugin:default',
  pluginId: 'other-plugin',
  profileId: 'default',
}

const codexSource = { providerId: 'codex-service', remoteSessionId: 'thread-1' } as const
const agySource = { providerId: 'agy-local', remoteSessionId: 'acp-1' } as const
const agyTarget = { providerId: 'agy-local', modelId: 'claude-sonnet-4' } as const
const codexTarget = { providerId: 'codex-service', modelId: 'gpt-5-codex' } as const

function makeSourceSnapshot(
  turns: PlatformContinuationInspectedSource['turns'],
  overrides: Partial<PlatformContinuationInspectedSource> = {},
): PlatformContinuationInspectedSource {
  const cwd = overrides.cwd ?? '/workspace/app'
  const configFingerprint = overrides.configFingerprint ?? 'cfg-v1'
  const status = overrides.status ?? 'active'
  const modelId = overrides.modelId ?? 'gpt-5-codex'
  return {
    status,
    isChannelOwned: false,
    hasActiveOrUncertainWork: false,
    cwd,
    configFingerprint,
    sourceVersion: overrides.sourceVersion ?? computeSourceVersion({
      session: codexSource,
      status,
      cwd,
      modelId,
      configFingerprint,
      turns,
    }),
    turns,
    supportsFork: false,
    modelId,
    ...overrides,
  }
}

function makeResolvedTarget(
  overrides: Partial<PlatformContinuationResolvedTarget> = {},
): PlatformContinuationResolvedTarget {
  return {
    destination: {
      runtimeId: 'agy',
      runtimeLabel: 'AGY',
      serviceId: 'native:agy',
      serviceLabel: 'AGY',
    },
    supported: true,
    preservesConfiguration: true,
    permissionRevision: 'perm-v1',
    targetConfigFingerprint: 'target-cfg-v1',
    ...overrides,
  }
}

describe('platform-continuation contracts and closed schemas', () => {
  it('rejects spoofed actor/channel fields and fresh mode in preview and start requests', () => {
    const validPreview = {
      contract: CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1,
      source: codexSource,
      target: agyTarget,
      mode: 'linked',
    }
    expect(validPlatformContinuationPreviewRequest(validPreview)).toBe(true)
    expect(validPlatformContinuationPreviewRequest({ ...validPreview, mode: 'fresh' })).toBe(false)
    expect(validPlatformContinuationPreviewRequest({ ...validPreview, actor: actorA })).toBe(false)
    expect(validPlatformContinuationPreviewRequest({ ...validPreview, channel: 'lark' })).toBe(false)
    expect(validPlatformContinuationPreviewRequest({
      ...validPreview,
      source: { ...codexSource, providerId: 'bad provider' },
    })).toBe(false)
    expect(validPlatformContinuationPreviewRequest({
      ...validPreview,
      target: { ...agyTarget, providerId: 'a'.repeat(129) },
    })).toBe(false)

    const validReq = {
      contract: CORDISX_PLATFORM_CONTINUATION_REQUEST_CONTRACT_V1,
      operationId: 'op-1',
      source: codexSource,
      target: agyTarget,
      mode: 'linked',
      historyCategories: ['user-text'],
      disclosureDigest: 'a'.repeat(64),
    }
    expect(validPlatformContinuationRequest(validReq)).toBe(true)
    expect(validPlatformContinuationRequest({ ...validReq, operationId: 'a'.repeat(129) })).toBe(false)
    expect(validPlatformContinuationRequest({ ...validReq, historyCategories: [] })).toBe(false)
    expect(validPlatformContinuationRequest({ ...validReq, mode: 'fork', historyCategories: ['user-text'] })).toBe(
      false,
    )
    expect(
      validPlatformContinuationRequest({ ...validReq, mode: 'fork', historyCategories: undefined }),
    ).toBe(false)
    for (const forged of ['actor', 'principal', 'channel', 'binding', 'accountId', 'tenantId', 'profileId', 'hostId']) {
      expect(validPlatformContinuationRequest({ ...validReq, [forged]: 'forged' })).toBe(false)
    }

    expect(validPlatformContinuationReconcileInput({ operationId: 'op-1' })).toBe(true)
    expect(validPlatformContinuationReconcileInput({ operationId: 'a'.repeat(129) })).toBe(false)
    expect(validPlatformContinuationReconcileInput({ operationId: 'op-1', extra: true })).toBe(false)

    expect(validPlatformContinuationResult({
      contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
      state: 'unknown',
      operationId: 'op-1',
    })).toBe(true)
    expect(validPlatformContinuationResult({
      contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
      state: 'unknown',
      operationId: 'op-1',
      code: 'RETRY',
    })).toBe(false)
  })
})

describe('platform-continuation history projection, reader, and multi-hop chain', () => {
  it('converts CordisXSessionProjection using id/state/kind cleanly without inventing unsupported categories', () => {
    const projection: CordisXSessionProjection = {
      contract: 'cordisx.platform-session/v1',
      schemaVersion: 1,
      ref: agySource,
      hostId: 'local',
      model: agyTarget,
      cwd: '/workspace/app',
      state: 'active',
      turns: [
        {
          id: 'turn-1',
          state: 'completed',
          items: [
            { id: 'i1', kind: 'user-message', text: 'Summarize the build failure' },
            { id: 'i2', kind: 'reasoning', text: 'hidden chain of thought' },
            { id: 'i3', kind: 'tool', text: 'grep output' },
            { id: 'i4', kind: 'unknown' },
            { id: 'i5', kind: 'assistant-message', text: 'It failed on missing export.' },
          ],
        },
        {
          id: 'turn-2',
          state: 'interrupted',
          items: [{ id: 'i6', kind: 'user-message' }],
        },
      ],
    }

    const converted = projectionToNativeTurns(projection)
    expect(converted.turns).toHaveLength(2)
    expect(converted.turns[0]).toEqual({
      id: 'turn-1',
      status: 'completed',
      items: [
        { type: 'userMessage', content: [{ type: 'text', text: 'Summarize the build failure' }] },
        { type: 'reasoning' },
        { type: 'agentMessage', text: 'It failed on missing export.' },
      ],
    })
    expect(converted.turns[1]).toEqual({
      id: 'turn-2',
      status: 'interrupted',
      items: [],
    })
    expect(converted.extraOmissions).toEqual(['unsupported'])

    const summary = summarizeNativeTurns(converted.turns, {
      extraOmissions: converted.extraOmissions,
    })
    expect(summary.categories).toEqual(['user-text', 'assistant-text'])
    expect(summary.omitted).toEqual(['raw-reasoning', 'encrypted-reasoning', 'unsupported'])
  })

  it('serves multi-hop linked history intersected across hops and blocks drift or inactive turns', async () => {
    const storePath = await makeStorePath()
    const store = await openStore(storePath)
    const state = await store.load()

    const sessionA = codexSource
    const sessionB = { providerId: 'agy-local', remoteSessionId: 'acp-b' } as const
    const sessionC = { providerId: 'codex-service', remoteSessionId: 'thread-c' } as const

    const turnsA = [
      {
        id: 'tA',
        status: 'completed',
        items: [
          {
            type: 'userMessage',
            content: [
              { type: 'text', text: 'User asks A' },
              { type: 'localImage', path: '/tmp/a.png' },
            ],
          },
          { type: 'agentMessage', text: 'Assistant answers A' },
          { type: 'commandExecution', command: 'npm test', aggregatedOutput: 'pass', exitCode: 0 },
        ],
      },
    ]
    const turnsB = [
      {
        id: 'tB',
        status: 'completed',
        items: [
          { type: 'userMessage', content: [{ type: 'text', text: 'User asks B' }] },
          { type: 'agentMessage', text: 'Assistant answers B' },
        ],
      },
    ]

    let versionA = computeSourceVersion({
      session: sessionA,
      status: 'active',
      cwd: '/workspace/app',
      modelId: 'gpt-5-codex',
      configFingerprint: 'cfg',
      turns: turnsA,
    })
    const versionB = computeSourceVersion({
      session: sessionB,
      status: 'active',
      cwd: '/workspace/app',
      modelId: 'claude-sonnet-4',
      configFingerprint: 'cfg',
      turns: turnsB,
    })

    await store.save({
      ...state,
      revisions: { 'logical:codex-service/thread-1': 2 },
      operations: {
        'op-ab': {
          operationId: 'op-ab',
          actor: actorA.actorKey,
          requestFingerprint: '{}',
          source: sessionA,
          target: agyTarget,
          mode: 'linked',
          historyCategories: ['user-text', 'assistant-text'],
          disclosureDigest: 'a'.repeat(64),
          logicalConversationId: 'logical:codex-service/thread-1',
          expectedRevision: 0,
          sourceVersion: versionA,
          sourceConfigFingerprint: 'cfg',
          state: 'applied',
          destination: sessionB,
          updatedAt: '2026-12-05T00:00:00.000Z',
        },
        'op-bc': {
          operationId: 'op-bc',
          actor: actorA.actorKey,
          requestFingerprint: '{}',
          source: sessionB,
          target: codexTarget,
          mode: 'linked',
          historyCategories: ['user-text', 'command'],
          disclosureDigest: 'b'.repeat(64),
          logicalConversationId: 'logical:codex-service/thread-1',
          expectedRevision: 1,
          sourceVersion: versionB,
          sourceConfigFingerprint: 'cfg',
          state: 'applied',
          destination: sessionC,
          updatedAt: '2026-12-05T00:01:00.000Z',
        },
      },
      relations: {
        [platformContinuationSessionKey(sessionB)]: {
          operationId: 'op-ab',
          logicalConversationId: 'logical:codex-service/thread-1',
          revision: 1,
          mode: 'linked',
          source: sessionA,
          destination: sessionB,
          historyCategories: ['user-text', 'assistant-text'],
          sourceVersion: versionA,
          actor: actorA.actorKey,
          createdAt: '2026-12-05T00:00:00.000Z',
        },
        [platformContinuationSessionKey(sessionC)]: {
          operationId: 'op-bc',
          logicalConversationId: 'logical:codex-service/thread-1',
          revision: 2,
          mode: 'linked',
          source: sessionB,
          destination: sessionC,
          historyCategories: ['user-text', 'command'],
          sourceVersion: versionB,
          actor: actorA.actorKey,
          createdAt: '2026-12-05T00:01:00.000Z',
        },
      },
    })

    let turnActive = true
    let permitAncestor = true
    let revokeDuringSourceRead = false
    let ancestorReads = 0
    const reader = new PlatformContinuationHistoryReader({
      store,
      authorizeRead: async grant => {
        if (
          grant.actor !== actorA.actorKey || grant.destination.remoteSessionId !== sessionC.remoteSessionId
          || grant.target.providerId !== codexTarget.providerId || grant.target.modelId !== codexTarget.modelId
        ) return false
        if (grant.source.remoteSessionId === sessionA.remoteSessionId) {
          return permitAncestor && grant.historyCategories.length === 1 && grant.historyCategories[0] === 'user-text'
        }
        return grant.source.remoteSessionId === sessionB.remoteSessionId
      },
      isTurnActive: async (session, turnId) =>
        turnActive && session.remoteSessionId === sessionC.remoteSessionId && turnId === 'turn-c-1',
      readSourceSnapshot: async (session) => {
        if (session.remoteSessionId === sessionB.remoteSessionId) {
          return { items: turnsB.flatMap((t) => t.items), sourceVersion: versionB, isChannelOwned: false }
        }
        if (session.remoteSessionId === sessionA.remoteSessionId) {
          ancestorReads++
          if (revokeDuringSourceRead) permitAncestor = false
          return { items: turnsA.flatMap((t) => t.items), sourceVersion: versionA, isChannelOwned: false }
        }
        return undefined
      },
    })

    // Hop 0 reads B (intersected ['user-text', 'command'] -> only user-text is emitted).
    const page1 = await reader.readForActiveSession({ session: sessionC, turnId: 'turn-c-1', limit: 10 })
    expect(page1.entries).toEqual([{ category: 'user-text', text: 'User asks B' }])
    expect(page1.omitted).toContain('not-authorized')
    expect(page1.truncated).toBe(true)
    expect(typeof page1.nextCursor).toBe('string')

    // Hop 1 reads A intersected across both hops -> ONLY ['user-text'], never assistant-text or command!
    const page2 = await reader.readForActiveSession({
      session: sessionC,
      turnId: 'turn-c-1',
      limit: 10,
      cursor: page1.nextCursor!,
    })
    expect(page2.entries).toEqual([{ category: 'user-text', text: 'User asks A' }])
    expect(page2.omitted).toEqual(['attachment', 'not-authorized'])
    expect(page2.truncated).toBe(false)

    // Permission for the immediate source does not transitively authorize reading the ancestor into C.
    permitAncestor = false
    await expect(reader.readForActiveSession({ session: sessionC, turnId: 'turn-c-1', cursor: page1.nextCursor! }))
      .rejects.toThrow('HISTORY_ACCESS_DENIED')
    expect(ancestorReads).toBe(1)
    permitAncestor = true
    revokeDuringSourceRead = true
    await expect(reader.readForActiveSession({ session: sessionC, turnId: 'turn-c-1', cursor: page1.nextCursor! }))
      .rejects.toThrow('HISTORY_ACCESS_DENIED')
    expect(ancestorReads).toBe(2)
    revokeDuringSourceRead = false
    permitAncestor = true
    // Source mutation invalidates remaining reads cleanly.
    versionA = 'drifted-version'
    await expect(
      reader.readForActiveSession({ session: sessionC, turnId: 'turn-c-1', cursor: page1.nextCursor! }),
    ).rejects.toThrow('CONTINUATION_SOURCE_DRIFT')

    // Inactive turn fails closed.
    turnActive = false
    await expect(
      reader.readForActiveSession({ session: sessionC, turnId: 'turn-c-1' }),
    ).rejects.toThrow('HISTORY_ACCESS_DENIED')
  })
})

describe('PlatformContinuationController lifecycle, security, and unknown fencing', () => {
  it('keeps a single journal owner and permits recovery only after release', async () => {
    const filePath = await makeStorePath()
    const first = await openStore(filePath)
    await expect(PlatformContinuationStore.open(filePath)).rejects.toThrow()
    await first.close()
    const second = await openStore(filePath)
    expect((await second.load()).version).toBe(1)
    await expect(first.load()).rejects.toThrow('PLATFORM_CONTINUATION_STORE_CLOSED')
  })

  function setupHarness(options: {
    readonly source?: PlatformContinuationInspectedSource | undefined
    readonly target?: PlatformContinuationResolvedTarget | undefined
    readonly createFn?: PlatformContinuationBackend['createDestination']
    readonly confirmFn?: PlatformContinuationBackend['confirmDestination']
    readonly inspectKnownDestinationReadOnly?: PlatformContinuationBackend['inspectKnownDestinationReadOnly']
  } = {}) {
    let currentSource = 'source' in options
      ? options.source
      : makeSourceSnapshot([
        {
          id: 't1',
          status: 'completed',
          items: [
            { type: 'userMessage', content: [{ type: 'text', text: 'Inspect bug' }] },
            { type: 'agentMessage', text: 'Found root cause.' },
            { type: 'commandExecution', command: 'ls', exitCode: 0 },
          ],
        },
      ])
    let currentTarget = 'target' in options ? options.target : makeResolvedTarget()
    const createSpy = vi.fn<PlatformContinuationBackend['createDestination']>(
      options.createFn ?? (async () => ({
        state: 'created',
        destination: { providerId: agyTarget.providerId, remoteSessionId: 'acp-new-1' },
      })),
    )
    const confirmSpy = vi.fn<PlatformContinuationBackend['confirmDestination']>(
      options.confirmFn ?? (async () => 'confirmed'),
    )
    let store: PlatformContinuationStore

    const init = async () => {
      const storePath = await makeStorePath()
      store = await openStore(storePath)
      const backend: PlatformContinuationBackend = {
        store,
        now: () => '2026-12-05T01:00:00.000Z',
        inspectSource: async () => currentSource,
        resolveTarget: async () => currentTarget,
        createDestination: createSpy,
        confirmDestination: confirmSpy,
        ...(options.inspectKnownDestinationReadOnly
          ? { inspectKnownDestinationReadOnly: options.inspectKnownDestinationReadOnly }
          : {}),
      }
      return {
        storePath,
        store,
        controller: new PlatformContinuationController(backend),
        setSource: (next: PlatformContinuationInspectedSource | undefined) => {
          currentSource = next
        },
        setTarget: (next: PlatformContinuationResolvedTarget | undefined) => {
          currentTarget = next
        },
        createSpy,
        confirmSpy,
      }
    }
    return init()
  }

  it('completes preview -> narrowed start -> applied, increments revision, and enforces idempotency vs conflict', async () => {
    const { controller, createSpy, confirmSpy } = await setupHarness()

    const previewRes = await controller.preview(actorA, {
      contract: CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1,
      source: codexSource,
      target: agyTarget,
      mode: 'linked',
    })
    expect(previewRes.ok).toBe(true)
    if (!previewRes.ok) return
    expect(validPlatformContinuationDisclosure(previewRes.value)).toBe(true)
    expect(previewRes.value.mode).toBe('linked')
    if (previewRes.value.mode === 'linked') {
      expect(previewRes.value.historyCategories).toEqual(['user-text', 'assistant-text', 'command'])
    }
    expect(previewRes.value.expectedRevision).toBe(0)

    // Caller selects a strict subset of disclosed categories.
    const startReq = {
      contract: CORDISX_PLATFORM_CONTINUATION_REQUEST_CONTRACT_V1,
      operationId: 'op-narrow-1',
      source: codexSource,
      target: agyTarget,
      mode: 'linked' as const,
      historyCategories: ['user-text'] as const,
      disclosureDigest: previewRes.value.disclosureDigest,
    }
    const startRes = await controller.start(actorA, startReq)
    expect(startRes).toEqual({
      ok: true,
      value: {
        contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
        state: 'applied',
        operationId: 'op-narrow-1',
        destination: { providerId: agyTarget.providerId, remoteSessionId: 'acp-new-1' },
      },
    })
    expect(createSpy).toHaveBeenCalledTimes(1)
    expect(confirmSpy).toHaveBeenCalledTimes(1)

    // Replay with exact actor and request returns cached result with 0 extra native creates.
    const replayRes = await controller.start(actorA, startReq)
    expect(replayRes).toEqual(startRes)
    expect(createSpy).toHaveBeenCalledTimes(1)

    // Reuse of same operationId with different request or different actor -> OPERATION_ID_CONFLICT.
    const widenedConflict = await controller.start(actorA, {
      ...startReq,
      historyCategories: ['user-text', 'command'],
    })
    expect(widenedConflict).toEqual({
      ok: true,
      value: {
        contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
        state: 'rejected',
        operationId: 'op-narrow-1',
        code: 'OPERATION_ID_CONFLICT',
      },
    })

    const crossActorConflict = await controller.start(actorB, startReq)
    expect(crossActorConflict).toEqual({
      ok: true,
      value: {
        contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
        state: 'rejected',
        operationId: 'op-narrow-1',
        code: 'OPERATION_ID_CONFLICT',
      },
    })
    for (
      const otherActor of [
        { ...actorA, pluginId: 'other-plugin' },
        { ...actorA, profileId: 'other-profile' },
      ]
    ) {
      expect(await controller.start(otherActor, startReq)).toMatchObject({
        ok: true,
        value: { state: 'rejected', code: 'OPERATION_ID_CONFLICT' },
      })
      expect(await controller.reconcile(otherActor, { operationId: startReq.operationId })).toMatchObject({
        ok: true,
        value: { state: 'unknown', operationId: startReq.operationId },
      })
    }
    expect(createSpy).toHaveBeenCalledTimes(1)

    // Subsequent preview sees incremented expectedRevision: 1.
    const nextPreview = await controller.preview(actorA, {
      contract: CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1,
      source: codexSource,
      target: agyTarget,
      mode: 'linked',
    })
    expect(nextPreview.ok).toBe(true)
    if (nextPreview.ok) {
      expect(nextPreview.value.expectedRevision).toBe(1)
    }
  })

  it('reconciles a signed start waiting for its reservation without claiming it was rejected', async () => {
    const { controller, store, createSpy } = await setupHarness()
    const preview = await controller.preview(actorA, {
      contract: CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1,
      source: codexSource,
      target: agyTarget,
      mode: 'linked',
    })
    if (!preview.ok) throw new Error(preview.error.message)
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const holdsReservation = store.runExclusive(async () => {
      entered.resolve()
      await release.promise
    })
    await entered.promise
    const operationId = 'op-waiting-for-reservation'
    const start = controller.start(actorA, {
      contract: CORDISX_PLATFORM_CONTINUATION_REQUEST_CONTRACT_V1,
      operationId,
      source: codexSource,
      target: agyTarget,
      mode: 'linked',
      historyCategories: ['user-text'],
      disclosureDigest: preview.value.disclosureDigest,
    })
    try {
      const unknown = {
        ok: true,
        value: { contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1, state: 'unknown', operationId },
      }
      expect(await controller.reconcile(actorA, { operationId })).toEqual(unknown)
      expect(await controller.reconcile(actorB, { operationId })).toEqual(unknown)
      expect(createSpy).not.toHaveBeenCalled()
    } finally {
      release.resolve()
      await holdsReservation
    }
    const result = await start
    expect(result).toMatchObject({ ok: true, value: { state: 'applied', operationId } })
    expect(await controller.reconcile(actorA, { operationId })).toEqual(result)
    expect(createSpy).toHaveBeenCalledTimes(1)
  })

  it('rejects tampered/cross-actor/stale digests, unauthorized categories, and mode mismatches with 0 effects', async () => {
    const { controller, createSpy, setSource, setTarget } = await setupHarness()

    const previewRes = await controller.preview(actorA, {
      contract: CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1,
      source: codexSource,
      target: agyTarget,
      mode: 'linked',
    })
    expect(previewRes.ok).toBe(true)
    if (!previewRes.ok) return

    // Unauthorized category outside disclosure fails closed.
    const extraCat = await controller.start(actorA, {
      contract: CORDISX_PLATFORM_CONTINUATION_REQUEST_CONTRACT_V1,
      operationId: 'op-bad-cat',
      source: codexSource,
      target: agyTarget,
      mode: 'linked',
      historyCategories: ['tool'],
      disclosureDigest: previewRes.value.disclosureDigest,
    })
    expect(extraCat).toEqual({
      ok: true,
      value: {
        contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
        state: 'rejected',
        operationId: 'op-bad-cat',
        code: 'HISTORY_CATEGORY_NOT_AUTHORIZED',
      },
    })

    // Cross-actor digest reuse fails closed.
    const crossActor = await controller.start(actorB, {
      contract: CORDISX_PLATFORM_CONTINUATION_REQUEST_CONTRACT_V1,
      operationId: 'op-bad-actor',
      source: codexSource,
      target: agyTarget,
      mode: 'linked',
      historyCategories: ['user-text'],
      disclosureDigest: previewRes.value.disclosureDigest,
    })
    expect(crossActor).toEqual({
      ok: true,
      value: {
        contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
        state: 'rejected',
        operationId: 'op-bad-actor',
        code: 'DISCLOSURE_STALE',
      },
    })

    // Mode mismatch (linked digest submitted as fork) fails closed.
    const modeSwap = await controller.start(actorA, {
      contract: CORDISX_PLATFORM_CONTINUATION_REQUEST_CONTRACT_V1,
      operationId: 'op-mode-swap',
      source: codexSource,
      target: agyTarget,
      mode: 'fork',
      disclosureDigest: previewRes.value.disclosureDigest,
    })
    expect(modeSwap.ok).toBe(true)
    if (modeSwap.ok) {
      expect(modeSwap.value.state).toBe('rejected')
    }

    // Destination label / permission revision change invalidates prior digest.
    setTarget(makeResolvedTarget({ permissionRevision: 'perm-v2' }))
    const permStale = await controller.start(actorA, {
      contract: CORDISX_PLATFORM_CONTINUATION_REQUEST_CONTRACT_V1,
      operationId: 'op-perm-stale',
      source: codexSource,
      target: agyTarget,
      mode: 'linked',
      historyCategories: ['user-text'],
      disclosureDigest: previewRes.value.disclosureDigest,
    })
    expect(permStale).toEqual({
      ok: true,
      value: {
        contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
        state: 'rejected',
        operationId: 'op-perm-stale',
        code: 'DISCLOSURE_STALE',
      },
    })

    // Source version change invalidates prior digest.
    setTarget(makeResolvedTarget({ permissionRevision: 'perm-v1' }))
    setSource(makeSourceSnapshot([
      {
        id: 't1',
        status: 'completed',
        items: [{ type: 'userMessage', content: [{ type: 'text', text: 'Edited source turn' }] }],
      },
    ]))
    const versionStale = await controller.start(actorA, {
      contract: CORDISX_PLATFORM_CONTINUATION_REQUEST_CONTRACT_V1,
      operationId: 'op-ver-stale',
      source: codexSource,
      target: agyTarget,
      mode: 'linked',
      historyCategories: ['user-text'],
      disclosureDigest: previewRes.value.disclosureDigest,
    })
    expect(versionStale).toEqual({
      ok: true,
      value: {
        contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
        state: 'rejected',
        operationId: 'op-ver-stale',
        code: 'DISCLOSURE_STALE',
      },
    })

    expect(createSpy).toHaveBeenCalledTimes(0)
  })

  it('rejects Channel-owned, busy, empty, escalating, and unsupported fork sources without fake success', async () => {
    const baseTurns = [{
      id: 't1',
      status: 'completed',
      items: [{ type: 'userMessage', content: [{ type: 'text', text: 'hi' }] }],
    }]

    const channelHarness = await setupHarness({
      source: makeSourceSnapshot(baseTurns, { isChannelOwned: true }),
    })
    const channelPreview = await channelHarness.controller.preview(actorA, {
      contract: CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1,
      source: codexSource,
      target: agyTarget,
      mode: 'linked',
    })
    expect(channelPreview.ok).toBe(false)
    if (!channelPreview.ok) expect(channelPreview.error.code).toBe('adapter-read-only')

    const busyHarness = await setupHarness({
      source: makeSourceSnapshot(baseTurns, { hasActiveOrUncertainWork: true }),
    })
    expect(
      (await busyHarness.controller.preview(actorA, {
        contract: CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1,
        source: codexSource,
        target: agyTarget,
        mode: 'linked',
      })).ok,
    ).toBe(false)

    const emptyHarness = await setupHarness({
      source: makeSourceSnapshot([{ id: 't1', status: 'completed', items: [{ type: 'reasoning' }] }]),
    })
    expect(
      (await emptyHarness.controller.preview(actorA, {
        contract: CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1,
        source: codexSource,
        target: agyTarget,
        mode: 'linked',
      })).ok,
    ).toBe(false)

    const unsupportedForkHarness = await setupHarness({
      source: makeSourceSnapshot(baseTurns, { supportsFork: false }),
    })
    const forkPreview = await unsupportedForkHarness.controller.preview(actorA, {
      contract: CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1,
      source: codexSource,
      target: agyTarget,
      mode: 'fork',
    })
    expect(forkPreview.ok).toBe(false)
    if (!forkPreview.ok) expect(forkPreview.error.code).toBe('adapter-unavailable')

    const escalatingHarness = await setupHarness({
      target: makeResolvedTarget({ preservesConfiguration: false }),
    })
    const escPreview = await escalatingHarness.controller.preview(actorA, {
      contract: CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1,
      source: codexSource,
      target: agyTarget,
      mode: 'linked',
    })
    expect(escPreview.ok).toBe(false)
    if (!escPreview.ok) expect(escPreview.error.code).toBe('permission-scope-denied')
  })

  it('transitions thrown/unconfirmed creation and recovered creating intents to unknown without retrying', async () => {
    const inspectKnownSpy = vi.fn(async () => true)
    const harness = await setupHarness({
      createFn: async () => {
        throw new Error('upstream timeout')
      },
      inspectKnownDestinationReadOnly: inspectKnownSpy,
    })

    const previewRes = await harness.controller.preview(actorA, {
      contract: CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1,
      source: codexSource,
      target: agyTarget,
      mode: 'linked',
    })
    expect(previewRes.ok).toBe(true)
    if (!previewRes.ok) return

    const req = {
      contract: CORDISX_PLATFORM_CONTINUATION_REQUEST_CONTRACT_V1,
      operationId: 'op-crash-1',
      source: codexSource,
      target: agyTarget,
      mode: 'linked' as const,
      historyCategories: ['user-text'] as const,
      disclosureDigest: previewRes.value.disclosureDigest,
    }
    const unknownOutcome = await harness.controller.start(actorA, req)
    expect(unknownOutcome).toEqual({
      ok: true,
      value: {
        contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
        state: 'unknown',
        operationId: 'op-crash-1',
      },
    })

    // Replaying same operationId returns unknown without calling createDestination a second time.
    expect(await harness.controller.start(actorA, req)).toEqual(unknownOutcome)
    expect(harness.createSpy).toHaveBeenCalledTimes(1)

    // Starting a new operationId on the fenced source rejects cleanly without creating.
    const blockedNext = await harness.controller.start(actorA, {
      ...req,
      operationId: 'op-after-unknown',
    })
    expect(blockedNext).toEqual({
      ok: true,
      value: {
        contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
        state: 'rejected',
        operationId: 'op-after-unknown',
        code: 'CONCURRENT_CONTINUATION_ACTIVE',
      },
    })
    expect(harness.createSpy).toHaveBeenCalledTimes(1)

    // Reconcile stays read-only, preserves actor isolation, and never promotes unknown to applied.
    expect(await harness.controller.reconcile(actorA, { operationId: 'op-crash-1' })).toEqual(unknownOutcome)
    expect(await harness.controller.reconcile(actorB, { operationId: 'op-crash-1' })).toEqual({
      ok: true,
      value: {
        contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
        state: 'unknown',
        operationId: 'op-crash-1',
      },
    })
    expect(inspectKnownSpy).toHaveBeenCalledTimes(0)

    // Simulated process restart while an intent was persisted in `creating` recovers it to `unknown`.
    const persisted = JSON.parse(await readFile(harness.storePath, 'utf8'))
    persisted.operations['op-interrupted'] = {
      ...persisted.operations['op-crash-1'],
      operationId: 'op-interrupted',
      state: 'creating',
    }
    delete persisted.operations['op-crash-1']
    await writeFile(harness.storePath, JSON.stringify(persisted), 'utf8')

    await harness.store.close()
    const restartedStore = await openStore(harness.storePath)
    const restartedController = new PlatformContinuationController({
      store: restartedStore,
      inspectSource: async () => undefined,
      resolveTarget: async () => undefined,
      createDestination: harness.createSpy,
      confirmDestination: harness.confirmSpy,
    })
    expect(await restartedController.reconcile(actorA, { operationId: 'op-interrupted' })).toEqual({
      ok: true,
      value: {
        contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
        state: 'unknown',
        operationId: 'op-interrupted',
      },
    })
    expect(harness.createSpy).toHaveBeenCalledTimes(1)
  })

  it('keeps unconfirmed destination creations in unknown state without exposing unverified destination', async () => {
    const harness = await setupHarness({
      confirmFn: async () => 'unconfirmed',
    })
    const previewRes = await harness.controller.preview(actorA, {
      contract: CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1,
      source: codexSource,
      target: agyTarget,
      mode: 'linked',
    })
    expect(previewRes.ok).toBe(true)
    if (!previewRes.ok) return

    const res = await harness.controller.start(actorA, {
      contract: CORDISX_PLATFORM_CONTINUATION_REQUEST_CONTRACT_V1,
      operationId: 'op-unconfirmed-1',
      source: codexSource,
      target: agyTarget,
      mode: 'linked',
      historyCategories: ['user-text'],
      disclosureDigest: previewRes.value.disclosureDigest,
    })
    expect(res).toEqual({
      ok: true,
      value: {
        contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
        state: 'unknown',
        operationId: 'op-unconfirmed-1',
      },
    })
  })
})
