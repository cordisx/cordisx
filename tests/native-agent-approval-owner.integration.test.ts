import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { createOwnerAdapterDocuments } from '../packages/cli/src/cli/owner-adapter-documents.js'
import { NativeAgentApprovalAuthority } from '../packages/cli/src/launcher/native-agent-approval-authority.js'
import { issueNativeSessionHostToken } from '../packages/cli/src/launcher/native-agent-session-rpc.js'
import { issueOwnerDocumentPrincipalToken } from '../packages/cli/src/launcher/owner-document-rpc.js'
import { CordisXAgentSessionRuntime } from '../packages/cli/src/renderer/agent-session-runtime.js'

it('preserves an approval owned by a different live client generation and retires a replaced owner', () => {
  const authority = new NativeAgentApprovalAuthority()
  const principal = {
    profileId: 'work',
    generation: 'owner',
    moduleGeneration: 'first',
    identity: { source: 'file:///fixture', pluginId: 'plugin' },
  }
  const asked = {
    type: 'approval/asked',
    data: { id: 'cx-approval.33333333-3333-4333-8333-333333333333', toolName: 'shell' },
  } as never
  let live = true
  authority.prepare({
    principal,
    connectionSecret: 'first',
    sessionId: 'session',
    current: () => live,
    existing: [],
    events: [asked],
  }).commit()
  const second = { ...principal, moduleGeneration: 'second' }
  expect(authority.abandoned(second, 'session', [asked])).toEqual([])
  live = false
  expect(authority.abandoned(second, 'session', [asked])).toEqual([
    'cx-approval.33333333-3333-4333-8333-333333333333',
  ])
})

it('lets the service settle only an outstanding approval from its live native connection', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'cx-agent-approval-owner-'))
  const controller = new AbortController()
  const identity = { source: 'file:///fixture', pluginId: 'plugin' }
  const principal = { profileId: 'work', generation: 'owner', moduleGeneration: 'module', identity }
  const openOwner = () =>
    createOwnerAdapterDocuments({
      homeDir: home,
      profileId: principal.profileId,
      generation: principal.generation,
      configured: [{ id: identity.pluginId, source: identity.source, entry: '/fixture.js', enabled: true }] as never,
      snapshot: () => ({ active: { plugins: [] }, registryEpoch: 0 }) as never,
    })
  const owner = openOwner()
  const make = (
    secret: string,
    signal?: AbortSignal,
    handler = owner,
    moduleGeneration = principal.moduleGeneration,
    readOnly = false,
  ) => {
    const nativeScope = {
      secret,
      profileId: principal.profileId,
      generation: principal.generation,
    }
    let request = 0
    return (operation: string, value: object = {}) =>
      handler({
        version: 1,
        requestId: `request-${++request}`,
        token: issueOwnerDocumentPrincipalToken(secret, { ...principal, moduleGeneration }),
        nativeToken: issueNativeSessionHostToken(nativeScope),
        operation,
        sessionId: 'session',
        ...value,
      }, { secret, current: write => !signal?.aborted && (!readOnly || !write), ...(signal ? { signal } : {}) })
  }
  const first = make('connection-one', controller.signal)
  const second = make('connection-two')
  const question = 'cx-approval.11111111-1111-4111-8111-111111111111'
  const another = 'cx-approval.22222222-2222-4222-8222-222222222222'
  const event = (seq: number, type: string, data: object) => ({
    $schema: 'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/session-event.v1.schema.json',
    contract: 'cordisx.session-event/v1',
    schemaVersion: 1,
    sessionId: 'session',
    seq,
    time: seq + 1,
    type,
    data,
  })
  const append = (call: typeof first, expectedSeq: number, events: object[]) =>
    call('native-session-append', { sessionGeneration: 1, expectedSeq, events })
  try {
    await first('native-session-save-binding', { threadId: 'thread', completedTurns: 0 })
    const injected = event(0, 'approval/decided', { id: question, outcome: 'allowed-once' })
    await expect(first('native-session-create', {
      session: {
        id: 'session',
        generation: 1,
        header: { id: 'session', formatVersion: 1, createdAt: 0, isSeeded: false },
        events: [injected],
      },
    })).rejects.toThrow('cannot create approval history')
    await first('native-session-create', {
      session: {
        id: 'session',
        generation: 1,
        header: { id: 'session', formatVersion: 1, createdAt: 0, isSeeded: false },
        events: [],
      },
    })
    const asked = event(0, 'approval/asked', { id: question, toolName: 'shell' })
    const decided = event(1, 'approval/decided', { id: question, outcome: 'allowed-once' })
    await append(first, 0, [asked])
    expect(await second('native-session-list')).toMatchObject([{ session: { events: [{ type: 'approval/asked' }] } }])
    expect(await make('connection-two', undefined, owner, 'different-client-module')('native-session-list'))
      .toMatchObject([{ session: { events: [{ type: 'approval/asked' }] } }])
    await expect(append(second, 1, [decided])).rejects.toThrow('no longer pending')
    await expect(append(make('connection-one', controller.signal, owner, 'replacement-module'), 1, [decided]))
      .rejects.toThrow('no longer pending')
    await append(first, 1, [decided])
    await append(first, 1, [decided]) // Exact recovery replay is idempotent.
    await expect(append(second, 1, [decided])).rejects.toThrow('replay unavailable')
    const restartedOrigin = make('connection-one', undefined, openOwner())
    await expect(append(restartedOrigin, 1, [decided])).rejects.toThrow('replay unavailable')
    await expect(append(first, 2, [event(2, 'approval/decided', { id: question, outcome: 'rejected' })]))
      .rejects.toThrow('no longer pending')
    await append(first, 2, [event(2, 'approval/asked', { id: another, toolName: 'shell' })])
    controller.abort()
    await expect(append(second, 3, [event(3, 'approval/decided', { id: another, outcome: 'allowed-once' })]))
      .rejects.toThrow('no longer pending')
    const restartedOwner = openOwner()
    const restarted = make('connection-two', undefined, restartedOwner)
    await expect(append(restarted, 3, [event(3, 'approval/decided', { id: another, outcome: 'allowed-once' })]))
      .rejects.toThrow('no longer pending')
    const preAdmission = make('connection-two', undefined, restartedOwner, principal.moduleGeneration, true)
    expect(await preAdmission('native-session-list')).toMatchObject([{
      session: {
        events: [
          { type: 'approval/asked' },
          { type: 'approval/decided' },
          { type: 'approval/asked' },
          { type: 'approval/decided', data: { id: another, outcome: 'unavailable' } },
        ],
      },
    }])
  } finally {
    controller.abort()
    await rm(home, { recursive: true, force: true })
  }
})

it('holds the Agent runtime decision until the service accepts its Session event', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'cx-agent-approval-runtime-'))
  const controller = new AbortController()
  const secret = 'native-owner'
  const identity = { source: 'file:///fixture', pluginId: 'plugin' }
  const principal = { profileId: 'work', generation: 'owner', moduleGeneration: 'module', identity }
  const handler = createOwnerAdapterDocuments({
    homeDir: home,
    profileId: principal.profileId,
    generation: principal.generation,
    configured: [{ id: identity.pluginId, source: identity.source, entry: '/fixture.js', enabled: true }] as never,
    snapshot: () => ({ active: { plugins: [] }, registryEpoch: 0 }) as never,
  })
  let request = 0
  const call = async (operation: string, value: object = {}) =>
    await handler({
      version: 1,
      requestId: `request-${++request}`,
      token: issueOwnerDocumentPrincipalToken(secret, principal),
      nativeToken: issueNativeSessionHostToken({
        secret,
        profileId: principal.profileId,
        generation: principal.generation,
      }),
      operation,
      sessionId: 'session',
      ...value,
    }, { secret, signal: controller.signal, current: () => !controller.signal.aborted })
  const runtime = new CordisXAgentSessionRuntime({
    driver: {
      create: async () => ({ status: 'accepted' }),
      resume: async () => ({ status: 'accepted' }),
      submit: async () => 'accepted',
      discard: async () => 'accepted',
      cancel: async () => 'accepted',
      onReplacement: () => () => {},
      dispose: () => {},
    },
    authorize: async () => true,
    persistence: {
      create: async session => {
        await call('native-session-create', { session })
      },
      append: async input => {
        await call('native-session-append', input)
      },
    },
  })
  const owner = { pluginId: `${identity.source}:${identity.pluginId}`, generation: 1 }
  try {
    await call('native-session-save-binding', { threadId: 'thread', completedTurns: 0 })
    const created = await runtime.create(owner, { sessionId: 'session' })
    if (created.status !== 'accepted') throw new Error('Agent creation failed')
    let release!: (outcome: 'allowed-once') => void
    let entered!: () => void
    const pending = new Promise<'allowed-once'>(resolve => release = resolve)
    const started = new Promise<void>(resolve => entered = resolve)
    let next = false
    await runtime.registerAnswerer(owner, created.handle.agent, async () => {
      if (!next) return 'allowed-once'
      entered()
      return await pending
    })
    expect(await runtime.requestApproval(owner, { agent: created.handle.agent, toolName: 'shell' }))
      .toMatchObject({ outcome: 'allowed-once' })
    next = true
    const late = runtime.requestApproval(owner, { agent: created.handle.agent, toolName: 'shell' })
    await started
    controller.abort()
    release('allowed-once')
    expect(await late).toMatchObject({ outcome: 'unavailable' })
  } finally {
    controller.abort()
    await runtime.dispose()
    await rm(home, { recursive: true, force: true })
  }
})
