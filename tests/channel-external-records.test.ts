import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { ChannelConversationStore } from '../packages/cli/src/launcher/channel-conversation-store.js'
import { parseChannelExternalRecords } from '../packages/cli/src/launcher/channel-external-records.js'
import { channelTerminalSchema } from '../packages/cli/src/launcher/channel-terminal-delivery.js'

const sessionId = 'cx-acp-00000000-0000-4000-8000-000000000001'
const turnId = 'cx-turn-00000000-0000-4000-8000-000000000002'

it('refuses a turn without an owned session or a ready session without a native identity', () => {
  const turn = { id: turnId, sessionId, operationId: 'operation', state: 'running' }
  expect(() => parseChannelExternalRecords({}, { [turnId]: turn })).toThrow('INVALID_EXTERNAL_RUNTIME_STORE')
  expect(() =>
    parseChannelExternalRecords({
      [sessionId]: {
        id: sessionId,
        runtime: 'agy',
        providerId: 'service',
        model: 'model',
        cwd: '/workspace',
        state: 'ready',
      },
    }, {})
  ).toThrow('INVALID_EXTERNAL_RUNTIME_STORE')
})

it('marks an interrupted external turn uncertain instead of replaying it after restart', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-external-records-'))
  const file = path.join(root, 'state.json')
  try {
    const first = await ChannelConversationStore.open(file)
    await first.mutate(state => {
      state.externalSessions = {
        [sessionId]: {
          id: sessionId,
          runtime: 'dsh',
          providerId: 'service',
          model: 'model',
          cwd: root,
          nativeId: 'native-session',
          state: 'ready',
        },
      }
      state.externalTurns = { [turnId]: { id: turnId, sessionId, operationId: 'operation', state: 'running' } }
      state.jobs.job = { id: 'job', recordId: 'input', autoCreate: true, sessionId, turnId, state: 'running' }
    })
    expect(first.snapshot().schemaVersion).toBe(4)
    await first.close()
    const second = await ChannelConversationStore.open(file)
    const snapshot = second.snapshot()
    expect(snapshot.externalSessions?.[sessionId]).toMatchObject({ nativeId: 'native-session', state: 'ready' })
    expect(snapshot.externalTurns?.[turnId]?.state).toBe('unknown')
    expect(snapshot.jobs.job).toMatchObject({ state: 'reconciliation-required', code: 'NATIVE_EFFECT_UNCERTAIN' })
    await second.mutate(state => {
      delete state.externalSessions
      delete state.externalTurns
      channelTerminalSchema(state)
    })
    expect(second.snapshot().schemaVersion).toBe(4)
    await second.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('marks v2 runtime settings before any external session is created', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-runtime-version-'))
  try {
    const store = await ChannelConversationStore.open(path.join(root, 'state.json'))
    expect(store.snapshot().schemaVersion).toBe(1)
    await store.mutate(state => {
      state.taskConfig = { defaults: { runtime: 'codex' }, scopes: [], permissions: [] }
    })
    expect(store.snapshot().schemaVersion).toBe(4)
    await store.close()
    const reopened = await ChannelConversationStore.open(path.join(root, 'state.json'))
    expect(reopened.snapshot().schemaVersion).toBe(4)
    expect(reopened.snapshot().taskConfig.defaults.runtime).toBe('codex')
    await reopened.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('fences a local runtime-permission choice even when no runtime is selected', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-runtime-consent-version-'))
  try {
    const store = await ChannelConversationStore.open(path.join(root, 'state.json'))
    await store.mutate(state => {
      state.taskConfig = { defaults: {}, scopes: [], permissions: [], externalRuntimePermissions: 'runtime-managed' }
    })
    expect(store.snapshot().schemaVersion).toBe(4)
    await store.close()
    const reopened = await ChannelConversationStore.open(path.join(root, 'state.json'))
    expect(reopened.snapshot().taskConfig.externalRuntimePermissions).toBe('runtime-managed')
    await reopened.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('keeps Claude effort and unknown effects across restart and fences an older store reader', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-claude-effort-version-'))
  const file = path.join(root, 'state.json')
  try {
    const store = await ChannelConversationStore.open(file)
    await store.mutate(state => {
      state.externalSessions = {
        [sessionId]: {
          id: sessionId,
          runtime: 'claude-code',
          providerId: 'service',
          model: 'model',
          effort: 'high',
          cwd: root,
          nativeId: 'native-session',
          state: 'ready',
        },
      }
      state.externalTurns = { [turnId]: { id: turnId, sessionId, operationId: 'operation', state: 'unknown' } }
      state.jobs.job = {
        id: 'job',
        recordId: 'input',
        autoCreate: true,
        sessionId,
        turnId,
        state: 'reconciliation-required',
        code: 'NATIVE_EFFECT_UNCERTAIN',
      }
    })
    expect(store.snapshot().schemaVersion).toBe(5)
    await store.close()
    const reopened = await ChannelConversationStore.open(file)
    expect(reopened.snapshot().externalSessions?.[sessionId]?.effort).toBe('high')
    expect(reopened.snapshot().externalTurns?.[turnId]?.state).toBe('unknown')
    expect(reopened.snapshot().jobs.job.state).toBe('reconciliation-required')
    await reopened.mutate(state => {
      delete state.externalSessions?.[sessionId]?.effort
      channelTerminalSchema(state)
    })
    expect(reopened.snapshot().schemaVersion).toBe(5)
    await reopened.close()
    expect(() =>
      parseChannelExternalRecords(
        {
          [sessionId]: {
            id: sessionId,
            runtime: 'claude-code',
            providerId: 'service',
            model: 'model',
            effort: 'high',
            cwd: root,
            nativeId: 'native-session',
            state: 'ready',
          },
        },
        {},
        4,
      )
    ).toThrow('INVALID_EXTERNAL_RUNTIME_STORE')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('admits AGY and DSH thought levels only in the separate Platform store and preserves Channel v4/v5 semantics', () => {
  const session = {
    id: sessionId,
    runtime: 'agy',
    providerId: 'native:agy',
    model: 'fixture',
    cwd: '/demo',
    nativeId: 'n',
    state: 'ready',
  }
  const parse = (row: typeof session & { effort?: string }, version: number, platform = false) =>
    parseChannelExternalRecords({ [sessionId]: row }, {}, version, platform)
  for (const version of [4, 5]) expect(() => parse(session, version)).not.toThrow()
  const restricted = { ...session, effort: 'low' }
  expect(() => parse(restricted, 5, true)).not.toThrow()
  expect(() => parse(restricted, 4, true)).toThrow()
  expect(() => parse(restricted, 5)).toThrow()
  expect(() => parse({ ...restricted, runtime: 'dsh' }, 5, true)).not.toThrow()
  expect(() => parse({ ...restricted, runtime: 'dsh' }, 4, true)).toThrow()
  expect(() => parse({ ...restricted, runtime: 'dsh' }, 5)).toThrow()
  expect(() => parse({ ...restricted, runtime: 'claude-code' }, 5)).not.toThrow()
})

it('replays the restricted Claude policy only from an owned Platform v7 record', () => {
  const session = {
    id: sessionId,
    runtime: 'claude-code',
    providerId: 'service',
    model: 'fixture',
    cwd: '/demo',
    state: 'ready',
    nativeId: 'native',
    creationOperationId: 'operation',
    continuationPolicy: 'claude-history-only/v1',
  }
  const parse = (row: unknown, version: number, platform: boolean) =>
    parseChannelExternalRecords({ [sessionId]: row }, {}, version, platform)
  expect(() => parse(session, 7, true)).not.toThrow()
  expect(() => parse(session, 6, true)).toThrow()
  expect(() => parse(session, 7, false)).toThrow()
  for (
    const change of [
      { runtime: 'agy' },
      { creationOperationId: undefined },
      { projectId: 'channel-project' },
      { continuationPolicy: 'other' },
      { pendingSelection: { providerId: 'other', model: 'fixture' } },
    ]
  ) expect(() => parse({ ...session, ...change }, 7, true)).toThrow()
})
