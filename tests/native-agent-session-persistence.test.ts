import { expect, test, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  issueNativeSessionHostToken,
  NativeAgentSessionBridge,
  nativeSessionOwnerHasSession,
  nativeSessionOwnerSessionIds,
} from '../packages/cli/src/launcher/native-agent-session-rpc.js'
import { OwnerDocumentStore } from '../packages/cli/src/launcher/owner-document-store.js'
import { issueOwnerDocumentPrincipalToken } from '../packages/cli/src/launcher/owner-document-rpc.js'
import { beginAgentToolRecovery, getAgentToolSetup } from '../packages/cli/src/renderer/plugin-agent-tools.js'
import { agentRuntimePolicyRecord } from '../packages/cli/src/agent-runtime-policy.js'
import { ownerAgentSessionAuthorization } from '../packages/cli/src/cli/owner-agent-session-authorization.js'
import { NativeAgentSessionPersistence } from '../packages/cli/src/renderer/native-agent-session-recovery.js'

test('native binding and recovery-afterward ledger share authenticated locked persistence', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'native-session-persistence-'))
  const identity = { source: 'file:///owned/chatroom.js', pluginId: 'chatroom' }
  const principal = { profileId: 'work', generation: 'launch', moduleGeneration: 'module', identity }
  const token = issueOwnerDocumentPrincipalToken('secret', principal)
  let active = true
  const options = {
    secret: 'secret',
    profileId: 'work',
    generation: 'launch',
    store: new OwnerDocumentStore(home),
    principalAllowed: (value: typeof principal) =>
      active && [identity.source, 'file:///owned/other.js'].includes(value.identity.source),
  }
  const nativeToken = issueNativeSessionHostToken(options)
  const bridge = new NativeAgentSessionBridge(options)
  let request = 0
  const call = (operation: string, data: object = {}) =>
    bridge.handle({
      version: 1,
      requestId: String(++request),
      token,
      nativeToken,
      operation,
      sessionId: 'original-session',
      ...data,
    })
  try {
    await expect(
      bridge.handle({
        version: 1,
        requestId: 'plugin-only',
        token,
        operation: 'native-session-list',
        source: 'host',
        pluginId: 'host',
      }),
    ).rejects.toThrow('Host native Session authority')
    expect(await call('native-session-load')).toBeNull()
    expect(await nativeSessionOwnerSessionIds({ homeDir: home, profileId: principal.profileId, identity })).toEqual([])
    expect(
      await nativeSessionOwnerHasSession({
        homeDir: home,
        profileId: principal.profileId,
        identity,
        sessionId: 'original-session',
      }),
    )
      .toBe(false)
    await call('native-session-save-binding', { threadId: 'original-native-thread', completedTurns: 1 })
    expect(await call('native-session-list', { projection: 'policy-targets' }))
      .toEqual([{ sessionId: 'original-session' }])
    expect(
      await nativeSessionOwnerHasSession({
        homeDir: home,
        profileId: principal.profileId,
        identity,
        sessionId: 'original-session',
      }),
    )
      .toBe(true)
    expect(await nativeSessionOwnerSessionIds({ homeDir: home, profileId: principal.profileId, identity }))
      .toEqual(['original-session'])
    const cachedReads = vi.spyOn(OwnerDocumentStore.prototype, 'load')
    try {
      expect(await nativeSessionOwnerSessionIds({ homeDir: home, profileId: principal.profileId, identity }))
        .toEqual(['original-session'])
      expect(cachedReads).toHaveBeenCalledTimes(1)
    } finally {
      cachedReads.mockRestore()
    }
    expect(
      await nativeSessionOwnerSessionIds({
        homeDir: home,
        profileId: principal.profileId,
        identity: { source: 'file:///owned/other.js', pluginId: 'other' },
      }),
    ).toEqual([])
    expect(
      await nativeSessionOwnerHasSession({
        homeDir: home,
        profileId: principal.profileId,
        identity: { source: 'file:///owned/other.js', pluginId: 'other' },
        sessionId: 'original-session',
      }),
    )
      .toBe(false)
    const routePolicy = agentRuntimePolicyRecord({
      profileId: principal.profileId,
      identity,
      capability: 'approvals.answer',
      sessionId: 'original-session',
      policy: 'allow-persistent',
    })
    const authorization = {
      homeDir: home,
      profileId: principal.profileId,
      identity: { id: identity.pluginId, source: identity.source },
      records: [routePolicy],
      requiresOwned: () => true,
      current: () => true,
    }
    expect(await ownerAgentSessionAuthorization(authorization)).toBe(true)
    expect(await ownerAgentSessionAuthorization({ ...authorization, homeDir: path.join(home, 'other') })).toBe(false)
    expect(await ownerAgentSessionAuthorization({ ...authorization, current: () => false })).toBe(false)
    const foreignToken = issueOwnerDocumentPrincipalToken('secret', {
      ...principal,
      identity: { source: 'file:///owned/other.js', pluginId: 'other' },
    })
    expect(
      await bridge.handle({
        version: 1,
        requestId: 'cross-owner',
        token: foreignToken,
        nativeToken,
        operation: 'native-session-load',
        sessionId: 'original-session',
        identity,
      }),
    ).toBeNull()
    const session = {
      id: 'original-session',
      generation: 1,
      header: { id: 'original-session', formatVersion: 1, createdAt: 100, isSeeded: true },
      events: [],
    }
    await call('native-session-create', { session })
    await Promise.all([
      call('native-session-append', {
        sessionGeneration: 1,
        expectedSeq: 0,
        events: [{
          $schema:
            'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/session-event.v1.schema.json',
          contract: 'cordisx.session-event/v1',
          schemaVersion: 1,
          sessionId: 'original-session',
          seq: 0,
          time: 101,
          type: 'turn/start',
          data: { turn: 2 },
        }],
      }),
      call('native-session-save-binding', { threadId: 'original-native-thread', completedTurns: 2 }),
    ])
    expect((await options.store.load({ profileId: principal.profileId, identity }, 'native-session-index')).status)
      .toBe('missing')
    const reloaded = new NativeAgentSessionBridge({ ...options, store: new OwnerDocumentStore(home) })
    const result = await reloaded.handle({
      version: 1,
      requestId: 'reload',
      token,
      nativeToken,
      operation: 'native-session-list',
    })
    expect(result).toMatchObject([{
      sessionId: 'original-session',
      threadId: 'original-native-thread',
      completedTurns: 2,
      session: { header: { isSeeded: true }, events: [{ type: 'turn/start', seq: 0 }] },
    }])
    await expect(call('native-session-save-binding', { threadId: 'foreign-thread', completedTurns: 2 })).rejects
      .toThrow('conflict')
    await expect(call('native-session-save-binding', { threadId: 'original-native-thread', completedTurns: 1 })).rejects
      .toThrow('conflict')
    const writes = vi.spyOn(options.store, 'replace')
    const detail = await call('native-session-detail')
    expect(detail).toEqual({ threadId: 'original-native-thread', revision: expect.any(Number) })
    expect(
      await bridge.handle({
        version: 1,
        requestId: 'foreign-detail',
        token: foreignToken,
        nativeToken,
        operation: 'native-session-detail',
        sessionId: 'original-session',
        identity,
      }),
    ).toBeNull()
    expect(await call('native-session-detail', { sessionId: 'missing' })).toBeNull()
    expect(writes).not.toHaveBeenCalled()
    active = false
    await expect(call('native-session-detail')).rejects.toThrow('stale')
    await expect(call('native-session-load')).rejects.toThrow('stale')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('refreshes native settings targets for the owning plugin and stops polling on disposal', async () => {
  vi.useFakeTimers()
  let records = [{ sessionId: 'session-a' }]
  const request = vi.fn(async () => records)
  const principal = { source: 'file:///plugin.js', pluginId: 'plugin', moduleGeneration: 'module', token: 'fixture' }
  const candidate = { ...principal, moduleGeneration: 'candidate-module', token: 'candidate-token' }
  const persistence = new NativeAgentSessionPersistence({ request } as never, [principal], 'host-token')
  const onSessions = vi.fn()
  try {
    await persistence.load()
    const unregister = persistence.register({ pluginId: 'file:///plugin.js:plugin', generation: 2 }, {
      principal: candidate,
      active: () => true,
      onSessions,
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(onSessions).toHaveBeenLastCalledWith(['session-a'])
    expect(request).toHaveBeenLastCalledWith(
      'candidate-token',
      expect.objectContaining({
        operation: 'native-session-list',
        projection: 'policy-targets',
      }),
    )
    records = [{ sessionId: 'session-a' }, { sessionId: 'session-b' }]
    await vi.advanceTimersByTimeAsync(5_000)
    expect(onSessions).toHaveBeenLastCalledWith(['session-a', 'session-b'])
    await persistence.create({ id: 'session-a' } as never)
    expect(request).toHaveBeenLastCalledWith('fixture', expect.objectContaining({ operation: 'native-session-create' }))
    unregister()
    const count = request.mock.calls.length
    await vi.advanceTimersByTimeAsync(5_000)
    expect(request).toHaveBeenCalledTimes(count)
  } finally {
    persistence.dispose()
    vi.useRealTimers()
  }
})

test('validated recovery blocks formerly unbound tool execution until a fresh binding', async () => {
  const sessionId = 'recovering-native-session'
  expect(await getAgentToolSetup(sessionId)).toEqual({ skills: [], commands: [] })
  await beginAgentToolRecovery(sessionId)
  await expect(getAgentToolSetup(sessionId)).rejects.toThrow('fresh binding')
})
