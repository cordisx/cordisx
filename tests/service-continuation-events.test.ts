import { expect, it } from 'vitest'
import { managerRouteSource } from '../packages/cli/src/cli/manager-route-source.js'
import {
  continuationEvents,
  continuationEventsForSessions,
  VisibleContinuationSessions,
} from '../packages/cli/src/cli/service-continuation-events.js'
import { createServiceRendererTasks } from '../packages/cli/src/cli/service-renderer-tasks.js'
import { ServiceRendererRuntimeGrants } from '../packages/cli/src/cli/service-renderer-runtime-grants.js'
import { ownerTaskPolicy, parseServiceTaskRequest } from '../packages/cli/src/cli/service-renderer-task-operations.js'
import {
  platformContinuationSessionKey,
  type PlatformContinuationStoreState,
} from '../packages/cli/src/launcher/platform-continuation-store.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V13 } from '../packages/cli/src/runtime-exact-request-permissions.js'

const source = { providerId: 'codex-source', remoteSessionId: 'session' }
const origin = { profileId: 'p', pluginId: 'app', sourceLocator: 'a'.repeat(64) }
const actor = JSON.stringify([
  JSON.stringify([origin.sourceLocator, 'sha256:' + 'b'.repeat(64)]),
  origin.pluginId,
  origin.profileId,
])
const dest = (n: number) => ({ providerId: 'dest', remoteSessionId: 'd' + n })
function fixture(n: number): PlatformContinuationStoreState {
  const state: PlatformContinuationStoreState = {
    version: 1,
    secret: 's',
    operations: {},
    relations: {},
    revisions: {},
  }
  for (let i = 0; i < n; i++) {
    const destination = dest(i), operationId = 'op' + i, createdAt = new Date(1000 * i).toISOString()
    const common = {
      operationId,
      actor,
      source,
      destination,
      mode: 'linked' as const,
      historyCategories: ['user-text'] as const,
      sourceVersion: 'v',
      logicalConversationId: 'l',
    }
    state.relations[platformContinuationSessionKey(destination)] = { ...common, revision: i + 1, createdAt }
    state.operations[operationId] = {
      ...common,
      state: 'applied',
      target: { providerId: destination.providerId, modelId: 'm' },
      expectedRevision: i,
      updatedAt: createdAt,
      requestFingerprint: 'f',
      sourceConfigFingerprint: 'cfg',
      disclosureDigest: 'digest',
    }
  }
  return state
}
it('projects each committed edge in both directions without authorizing discovery of the other participant', () => {
  const state = fixture(66)
  const page = continuationEvents(state, origin, source, () => false)
  expect(page.truncated).toBe(true)
  expect(page.events).toHaveLength(64)
  expect(page.events[0]?.operationId).toBe('op2')
  expect(page.events.at(-1)).toEqual({
    operationId: 'op65',
    direction: 'outgoing',
    mode: 'linked',
    occurredAt: new Date(65000).toISOString(),
  })
  const incoming = continuationEvents(state, origin, dest(65), () => false)
  expect(incoming.events[0]).toMatchObject({ direction: 'incoming', targetModel: { providerId: 'dest', modelId: 'm' } })
  expect(incoming.events[0]).not.toHaveProperty('peer')
  expect(continuationEvents(state, origin, dest(65), () => true).events[0]?.peer).toEqual(source)
  expect(continuationEvents(state, origin, source, () => true).events.at(-1)).toMatchObject({
    peer: dest(65),
    targetModel: { providerId: 'dest', modelId: 'm' },
  })
  for (
    const privateOrigin of [{ ...origin, profileId: 'other' }, { ...origin, sourceLocator: 'c'.repeat(64) }, {
      ...origin,
      pluginId: 'other',
    }]
  ) {
    expect(continuationEvents(state, privateOrigin, source, () => true).events).toEqual([])
  }
  expect(continuationEvents(state, origin, { ...source, providerId: 'elsewhere' }, () => true).events).toEqual([])
})
it('omits unresolved, inconsistent and unbound legacy records', () => {
  const state = fixture(6)
  state.operations.op0 = { ...state.operations.op0!, state: 'unknown' }
  state.operations.op1 = { ...state.operations.op1!, state: 'rejected' }
  state.operations.op2 = { ...state.operations.op2!, state: 'creating' }
  state.operations.op3 = { ...state.operations.op3!, destination: dest(1) }
  state.operations.op4 = { ...state.operations.op4!, actor: 'unbound' }
  state.operations.op5 = { ...state.operations.op5!, target: { providerId: source.providerId, modelId: 'wrong' } }
  expect(continuationEvents(state, origin, source, () => true).events).toEqual([])
})
it('restricts peers to the filtered successful result and live permission in the same renderer and generation', () => {
  const seen = new VisibleContinuationSessions(), renderer = new AbortController(), other = new AbortController()
  let current = true
  seen.rememberResult(
    renderer.signal,
    'generation1',
    'list',
    { ok: false, error: { sessions: [{ ref: dest(0) }] } },
    () => current,
  )
  expect(seen.visible(renderer.signal, 'generation1', dest(0))).toBe(false)
  seen.rememberResult(
    renderer.signal,
    'generation1',
    'list',
    { ok: true, value: { sessions: [{ ref: source }] } },
    () => current,
  )
  expect(seen.visible(renderer.signal, 'generation1', source)).toBe(true)
  expect(seen.visible(renderer.signal, 'generation1', dest(1))).toBe(false)
  expect(seen.visible(other.signal, 'generation1', source)).toBe(false)
  expect(seen.visible(renderer.signal, 'generation2', source)).toBe(false)
  current = false
  expect(seen.visible(renderer.signal, 'generation1', source)).toBe(false)
  seen.rememberResult(renderer.signal, 'generation2', 'read', { ok: true, value: { ref: dest(1) } }, () => true)
  seen.rememberResult(renderer.signal, 'generation2', 'read', {
    ok: true,
    value: { ref: source, sessions: [{ ref: dest(2) }] },
  }, () => true)
  expect(seen.visible(renderer.signal, 'generation2', dest(2))).toBe(false)
  renderer.abort()
  expect(seen.visible(renderer.signal, 'generation2', dest(1))).toBe(false)
})

it('projects linked continuation chains in batch for listTasks summaries and filters unauthorized peers', () => {
  const sessionA = { providerId: 'codex', remoteSessionId: 'sA' }
  const sessionB = { providerId: 'claude', remoteSessionId: 'sB' }
  const sessionC = { providerId: 'agy', remoteSessionId: 'sC' }
  const sessionHidden = { providerId: 'agy', remoteSessionId: 'sHidden' }
  const sessionStandalone = { providerId: 'codex', remoteSessionId: 'sSolo' }
  const state: PlatformContinuationStoreState = {
    version: 1,
    secret: 's',
    operations: {},
    relations: {},
    revisions: {},
  }
  const addEdge = (
    operationId: string,
    edgeSource: { providerId: string; remoteSessionId: string },
    edgeDest: { providerId: string; remoteSessionId: string },
    index: number,
  ) => {
    const createdAt = new Date(10_000 * (index + 1)).toISOString()
    const common = {
      operationId,
      actor,
      source: edgeSource,
      destination: edgeDest,
      mode: 'linked' as const,
      historyCategories: ['user-text'] as const,
      sourceVersion: 'v',
      logicalConversationId: 'chain-1',
    }
    state.relations[platformContinuationSessionKey(edgeDest)] = { ...common, revision: index + 1, createdAt }
    state.operations[operationId] = {
      ...common,
      state: 'applied',
      target: { providerId: edgeDest.providerId, modelId: 'model-' + index },
      expectedRevision: index,
      updatedAt: createdAt,
      requestFingerprint: 'f',
      sourceConfigFingerprint: 'cfg',
      disclosureDigest: 'digest',
    }
  }
  addEdge('op-ab', sessionA, sessionB, 0)
  addEdge('op-bc', sessionB, sessionC, 1)
  addEdge('op-ch', sessionC, sessionHidden, 2)

  const authorizedKeys = new Set([sessionA, sessionB, sessionC, sessionStandalone].map(platformContinuationSessionKey))
  const batch = continuationEventsForSessions(
    state,
    origin,
    [sessionA, sessionB, sessionC, sessionStandalone],
    peer => authorizedKeys.has(platformContinuationSessionKey(peer)),
  )
  expect(batch.has(platformContinuationSessionKey(sessionStandalone))).toBe(false)
  expect(batch.get(platformContinuationSessionKey(sessionA))?.events).toEqual([
    expect.objectContaining({
      operationId: 'op-ab',
      direction: 'outgoing',
      mode: 'linked',
      peer: sessionB,
      targetModel: { providerId: 'claude', modelId: 'model-0' },
    }),
  ])
  expect(batch.get(platformContinuationSessionKey(sessionB))?.events).toEqual([
    expect.objectContaining({ operationId: 'op-ab', direction: 'incoming', peer: sessionA }),
    expect.objectContaining({ operationId: 'op-bc', direction: 'outgoing', peer: sessionC }),
  ])
  // sessionC sees authorized peer B, while unauthorized peer sessionHidden is never disclosed.
  const cEvents = batch.get(platformContinuationSessionKey(sessionC))?.events ?? []
  expect(cEvents).toHaveLength(2)
  expect(cEvents[0]).toMatchObject({ operationId: 'op-bc', direction: 'incoming', peer: sessionB })
  expect(cEvents[1]).toMatchObject({ operationId: 'op-ch', direction: 'outgoing' })
  expect(cEvents[1]).not.toHaveProperty('peer')
  expect(cEvents[1]).not.toHaveProperty('targetModel')
})

it('attaches authorized continuationEvents on listTasks summaries on first load and strips untrusted runtime events', async () => {
  const id = 'conversations'
  const ownerIdentity = { id, source: 'https://example.test/conversations' }
  const integrity = 'sha256:' + 'a'.repeat(64)
  const moduleGeneration = 'gen-list-1'
  const profileId = 'default'
  const sourceLocator = managerRouteSource(profileId, id, ownerIdentity.source)
  const webActor = JSON.stringify([JSON.stringify([sourceLocator, integrity]), id, profileId])
  const sessionA = { providerId: 'codex', remoteSessionId: 'a1' }
  const sessionB = { providerId: 'claude', remoteSessionId: 'b1' }
  const sessionOutside = { providerId: 'claude', remoteSessionId: 'outside1' }
  const sessionSolo = { providerId: 'codex', remoteSessionId: 'solo1' }
  const state: PlatformContinuationStoreState = {
    version: 1,
    secret: 's',
    operations: {},
    relations: {},
    revisions: {},
  }
  const addEdge = (
    operationId: string,
    edgeSource: { providerId: string; remoteSessionId: string },
    edgeDest: { providerId: string; remoteSessionId: string },
    index: number,
  ) => {
    const createdAt = new Date(5_000 * (index + 1)).toISOString()
    const common = {
      operationId,
      actor: webActor,
      source: edgeSource,
      destination: edgeDest,
      mode: 'linked' as const,
      historyCategories: ['user-text'] as const,
      sourceVersion: 'v',
      logicalConversationId: 'logical-1',
    }
    state.relations[platformContinuationSessionKey(edgeDest)] = { ...common, revision: index + 1, createdAt }
    state.operations[operationId] = {
      ...common,
      state: 'applied',
      target: { providerId: edgeDest.providerId, modelId: 'm-' + index },
      expectedRevision: index,
      updatedAt: createdAt,
      requestFingerprint: 'f',
      sourceConfigFingerprint: 'cfg',
      disclosureDigest: 'digest',
    }
  }
  addEdge('op-1', sessionA, sessionB, 0)
  addEdge('op-2', sessionB, sessionOutside, 1)

  const manifest = {
    $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V13,
    schemaVersion: 13,
    id,
    services: [],
    capabilities: [{ name: 'tasks.catalog.read', required: false, scope: { cwdRoots: ['/allowed'] } }],
  }
  const listPolicy = {
    ...ownerTaskPolicy({
      manifest,
      profileId,
      identity: ownerIdentity,
      request: parseServiceTaskRequest('list', { cwd: '/allowed' }),
    }),
    policy: 'allow-persistent' as const,
  }
  const controller = new AbortController()
  const context = {
    signal: controller.signal,
    admitted: true,
    ownerGeneration: 'owner',
    rendererId: 'renderer-1',
    profileId,
  }
  const evidence = {
    ownerIdentity,
    identity: { id, source: 'alias' },
    artifact: { version: '1.0.0', integrity },
    digest: integrity,
    moduleGeneration,
  }
  const grants = new ServiceRendererRuntimeGrants()
  const channel = createServiceRendererTasks({
    homeDir: 'fixture',
    profileId,
    documents: {
      principal: () => ({
        kind: 'active' as const,
        identity: evidence.identity,
        ownerIdentity,
        moduleGeneration,
        isCurrent: () => !controller.signal.aborted,
      }),
    } as never,
    bootstrap: {
      permissionAccess: {
        evidence: () => evidence,
        isCurrentEvidence: () => !controller.signal.aborted,
        snapshot: () => [listPolicy],
        runtimeOnceGrants: grants,
      },
    } as never,
    loadPackage: (async () => ({
      digest: integrity,
      artifactIntegrity: integrity,
      identitySource: ownerIdentity.source,
      manifest: { id, version: '1.0.0', runtimeManifest: manifest },
    })) as never,
    platform: {
      listTasks: async () => ({
        ok: true,
        value: {
          contract: 'cordisx.platform-session-page/v1',
          schemaVersion: 1,
          query: { cwd: '/allowed' },
          snapshotId: 'snap-1',
          sessions: [
            {
              contract: 'cordisx.platform-session/v1',
              schemaVersion: 1,
              ref: sessionA,
              hostId: 'h',
              model: { providerId: 'codex', modelId: 'gpt-5' },
              cwd: '/allowed',
              state: 'active',
            },
            {
              contract: 'cordisx.platform-session/v1',
              schemaVersion: 1,
              ref: sessionB,
              hostId: 'h',
              model: { providerId: 'claude', modelId: 'm-0' },
              cwd: '/allowed',
              state: 'active',
            },
            {
              contract: 'cordisx.platform-session/v1',
              schemaVersion: 1,
              ref: sessionOutside,
              hostId: 'h',
              model: { providerId: 'claude', modelId: 'm-1' },
              cwd: '/forbidden',
              state: 'active',
            },
            {
              contract: 'cordisx.platform-session/v1',
              schemaVersion: 1,
              ref: sessionSolo,
              hostId: 'h',
              model: { providerId: 'codex', modelId: 'gpt-5' },
              cwd: '/allowed',
              state: 'active',
              // Untrusted runtime-supplied continuationEvents must be stripped.
              continuationEvents: {
                contract: 'cordisx.platform-continuation-events/v1',
                schemaVersion: 1,
                truncated: false,
                events: [{
                  operationId: 'forged',
                  occurredAt: '2026-01-01T00:00:00.000Z',
                  direction: 'outgoing',
                  mode: 'linked',
                }],
              },
            },
          ],
        },
      }),
      webContinuation: {
        eventsForSessions: async (reqOrigin, sessions, visible) =>
          continuationEventsForSessions(state, reqOrigin, sessions, visible),
      },
    } as never,
  })

  const payload = JSON.stringify({
    version: 1,
    requestId: 'req-list-1',
    token: 'a'.repeat(64),
    authorizationRequestId: 'auth-list-1',
    operation: 'list',
    input: { cwd: '/allowed' },
  })
  const response = await channel.prepare(payload, context).dispatch() as {
    value: { ok: true; value: { sessions: Array<{ ref: { remoteSessionId: string }; continuationEvents?: unknown }> } }
  }
  expect(response.value.ok).toBe(true)
  const sessions = response.value.value.sessions
  expect(sessions.map(s => s.ref.remoteSessionId)).toEqual(['a1', 'b1', 'solo1'])

  const summaryA = sessions[0]!
  const summaryB = sessions[1]!
  const summarySolo = sessions[2]!
  expect(summaryA.continuationEvents).toEqual({
    contract: 'cordisx.platform-continuation-events/v1',
    schemaVersion: 1,
    truncated: false,
    events: [{
      operationId: 'op-1',
      occurredAt: new Date(5_000).toISOString(),
      mode: 'linked',
      direction: 'outgoing',
      peer: sessionB,
      targetModel: { providerId: 'claude', modelId: 'm-0' },
    }],
  })
  expect(summaryB.continuationEvents).toEqual({
    contract: 'cordisx.platform-continuation-events/v1',
    schemaVersion: 1,
    truncated: false,
    events: [
      {
        operationId: 'op-1',
        occurredAt: new Date(5_000).toISOString(),
        mode: 'linked',
        direction: 'incoming',
        peer: sessionA,
        targetModel: { providerId: 'claude', modelId: 'm-0' },
      },
      {
        operationId: 'op-2',
        occurredAt: new Date(10_000).toISOString(),
        mode: 'linked',
        direction: 'outgoing',
      },
    ],
  })
  // Forged continuationEvents on an unlinked session must be stripped.
  expect(summarySolo.continuationEvents).toBeUndefined()
})
