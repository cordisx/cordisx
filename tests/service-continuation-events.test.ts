import { expect, it } from 'vitest'
import { continuationEvents, VisibleContinuationSessions } from '../packages/cli/src/cli/service-continuation-events.js'
import {
  platformContinuationSessionKey,
  type PlatformContinuationStoreState,
} from '../packages/cli/src/launcher/platform-continuation-store.js'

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
