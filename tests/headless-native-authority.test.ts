import { describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { JsonLineRpcError } from '../packages/cli/src/providers/json-line-rpc.js'

const execution = vi.hoisted(() => ({
  prepare: vi.fn(async (_method: string, params: unknown) => ({ params, captureId: 'capture' })),
  complete: vi.fn(async () => {}),
  abandon: vi.fn(async () => {}),
  uncertain: vi.fn(async () => {}),
  observe: vi.fn(async () => {}),
  close: vi.fn(async () => {}),
  read: vi.fn(() => undefined),
}))
vi.mock('../packages/cli/src/launcher/chat-execution-preferences.js', () => ({
  ChatExecutionPreferences: { open: async () => execution },
}))
import { createHeadlessNativeAuthority } from '../packages/cli/src/launcher/headless-native-authority.js'
import { headlessKnownNewThreadDefault, HeadlessWorkMode } from '../packages/cli/src/launcher/headless-work-mode.js'

const input = {
  homeDir: '/state',
  configPath: '/state/config.json',
  appId: 'codex',
  profileId: 'test',
  report: () => {},
}
describe('headless native authority', () => {
  it.each(
    [
      ['codex-cli 0.149.1', 'default'],
      ['codex-cli 0.167.0-alpha.3.2', 'default'],
      ['codex-cli 0.171.0-alpha.13.2', 'default'],
      ['codex-cli 0.171.0-alpha.13.1', undefined],
      ['codex-cli 0.172.0', 'default'],
      ['codex-cli 0.173.0', 'default'],
      ['codex-cli 0.173.1', undefined],
      ['codex-cli 0.172.1', undefined],
      ['codex-cli 0.172.0-alpha.1', undefined],
    ] as const,
  )('uses verified new-session work mode only for %s', async (version, expected) => {
    const native = await createHeadlessNativeAuthority({
      ...input,
      knownNewThreadDefault: headlessKnownNewThreadDefault(version),
    })
    try {
      await native.authority.nativeRequest!('thread/start', {}, async () => ({ thread: { id: 'owned' } }))
      expect(native.authority.confirmedWorkMode!('owned')).toBe(expected)
      await native.authority.nativeRequest!('thread/resume', { threadId: 'owned' }, async () => ({}))
      expect(native.authority.confirmedWorkMode!('owned')).toBeUndefined()
    } finally {
      await native.close()
    }
  })
  it('restores a confirmed selection on resume while preserving a later explicit choice', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cx-headless-resume-'))
    const record = {
      hostId: 'local',
      threadId: 'thread',
      revision: 1,
      appliedRevision: 1,
      application: 'applied',
      effective: { modelProvider: 'provider', model: 'model' },
    }
    execution.read.mockReturnValue(record as never)
    const native = await createHeadlessNativeAuthority({ ...input, homeDir: root })
    const next = vi.fn(async () => ({ thread: { id: 'thread' } }))
    try {
      await native.authority.nativeRequest!('thread/resume', { threadId: 'thread' }, next)
      expect(next).toHaveBeenLastCalledWith({ threadId: 'thread', modelProvider: 'provider', model: 'model' })
      await native.authority.nativeRequest!('thread/resume', {
        threadId: 'thread',
        modelProvider: 'new-provider',
        model: 'new-model',
      }, next)
      expect(next).toHaveBeenLastCalledWith({
        threadId: 'thread',
        modelProvider: 'new-provider',
        model: 'new-model',
      })
      execution.read.mockReturnValue({ ...record, application: 'unknown' } as never)
      await native.authority.nativeRequest!('thread/resume', { threadId: 'thread' }, next)
      expect(next).toHaveBeenLastCalledWith({ threadId: 'thread' })
    } finally {
      execution.read.mockReturnValue(undefined)
      await native.close()
      await rm(root, { recursive: true, force: true })
    }
  })
  it('does not infer a mode when two writes overlap, even if a notification agrees', () => {
    const evidence = new HeadlessWorkMode(false)
    const first = evidence.begin('thread'), second = evidence.begin('thread')
    evidence.observe('thread', 'default')
    first(true, 'default', false)
    second(true, 'default', false)
    expect(evidence.get('thread')).toBeUndefined()
  })
  it('applies a later version probe only to newly created sessions', () => {
    const evidence = new HeadlessWorkMode(false)
    evidence.started('before')
    evidence.setKnownNewThreadDefault(true)
    evidence.started('after')
    expect(evidence.get('before')).toBeUndefined()
    expect(evidence.get('after')).toBe('default')
  })
  it('requires the actual native request id and delegates exact approval to shared chat control', async () => {
    const native = await createHeadlessNativeAuthority(input)
    const events: Record<string, unknown>[] = []
    native.authority.subscribeApprovals!(event => events.push(event))
    const params = { threadId: 'thread', turnId: 'turn', itemId: 'item' }
    expect(() => native.authority.request('item/commandExecution/requestApproval', params)).toThrow('ID_UNAVAILABLE')
    const response = native.authority.request('item/commandExecution/requestApproval', params, 41)
    await vi.waitFor(() => expect(events).toHaveLength(1))
    const result = native.authority.respondApproval!({
      reference: events[0]!.reference,
      requestId: 41,
      ...params,
      decision: 'accept',
    })
    await expect(result).rejects.toThrow('HEADLESS_APPROVAL_WRITE_UNCONFIRMED')
    expect(await response).toEqual({ decision: 'accept' })
    expect(
      await native.authority.respondApproval!({
        reference: events[0]!.reference,
        requestId: 41,
        ...params,
        decision: 'accept',
      }),
    ).toEqual({ status: 'expired' })
    await native.close()
  })
  it('retires pending approvals and mode evidence when the backend disconnects', async () => {
    const native = await createHeadlessNativeAuthority({ ...input, knownNewThreadDefault: true })
    const events: Record<string, unknown>[] = []
    const continuation = vi.fn()
    native.authority.subscribeApprovals!(event => events.push(event))
    native.authority.subscribeContinuationEvents!(continuation)
    await native.authority.nativeRequest!('thread/start', {}, async () => ({ thread: { id: 'thread' } }))
    const params = { threadId: 'thread', turnId: 'turn', itemId: 'item' }
    const pending = Promise.resolve(native.authority.request('item/commandExecution/requestApproval', params, 41))
    const rejected = expect(pending).rejects.toThrow('HEADLESS_BACKEND_DISCONNECTED')
    native.authority.notification!('cordisx/connection/closed', {})
    await rejected
    expect(events).toMatchObject([{ event: 'requested' }, { event: 'cancelled' }])
    expect(native.authority.confirmedWorkMode!('thread')).toBeUndefined()
    expect(continuation).toHaveBeenCalledWith('cordisx/connection/closed', {})
    expect(
      await native.authority.respondApproval!({
        reference: events[0]!.reference,
        requestId: 41,
        ...params,
        decision: 'accept',
      }),
    ).toEqual({ status: 'expired' })
    await native.close()
  })
  it('applies the existing execution store around the actual native request', async () => {
    const native = await createHeadlessNativeAuthority(input)
    const next = vi.fn(async () => ({ thread: { id: 'thread' } }))
    await native.authority.nativeRequest!('thread/start', { cwd: '/work' }, next)
    expect(execution.prepare).toHaveBeenCalledWith('thread/start', { cwd: '/work' })
    expect(execution.complete).toHaveBeenCalledWith('capture', true, { thread: { id: 'thread' } })
    await native.close()
  })
  it('abandons a prepared resume when the confirmed selection changes before dispatch', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cx-headless-fence-'))
    const record = {
      hostId: 'local',
      threadId: 'thread',
      revision: 1,
      appliedRevision: 1,
      application: 'applied',
      effective: { modelProvider: 'provider', model: 'model' },
    }
    execution.abandon.mockClear()
    execution.uncertain.mockClear()
    execution.read.mockReturnValueOnce(record as never).mockReturnValueOnce({
      ...record,
      effective: { modelProvider: 'provider', model: 'changed' },
    } as never)
    const native = await createHeadlessNativeAuthority({ ...input, homeDir: root })
    const next = vi.fn(async () => ({}))
    try {
      await expect(native.authority.nativeRequest!('thread/resume', { threadId: 'thread' }, next))
        .rejects.toThrow('RESUME_SELECTION_CHANGED')
      expect(next).not.toHaveBeenCalled()
      expect(execution.abandon).toHaveBeenCalledWith('capture')
      expect(execution.uncertain).not.toHaveBeenCalled()
    } finally {
      execution.read.mockReturnValue(undefined)
      await native.close()
      await rm(root, { recursive: true, force: true })
    }
  })
  it('records an uncertain native write after dispatch fails and releases its capture', async () => {
    const native = await createHeadlessNativeAuthority(input)
    execution.abandon.mockClear()
    execution.uncertain.mockClear()
    try {
      await expect(native.authority.nativeRequest!('turn/start', { threadId: 'thread' }, async () => {
        throw new Error('connection lost')
      })).rejects.toThrow('connection lost')
      expect(execution.uncertain).toHaveBeenCalledWith('capture')
      expect(execution.abandon).not.toHaveBeenCalled()
    } finally {
      await native.close()
    }
  })
  it('abandons execution capture without sticky NATIVE_EFFECT_UNCERTAIN on deterministic pre-dispatch RPC rejections', async () => {
    const native = await createHeadlessNativeAuthority(input)
    try {
      for (
        const rpcError of [
          new JsonLineRpcError('turn/start failed: thread not found: thread', -32600),
          new JsonLineRpcError(
            'thread/resume failed: failed to acquire thread-writer-lock: held by another process',
            -32600,
          ),
        ]
      ) {
        execution.abandon.mockClear()
        execution.uncertain.mockClear()
        await expect(native.authority.nativeRequest!('thread/resume', { threadId: 'thread' }, async () => {
          throw rpcError
        })).rejects.toThrow(rpcError.message)
        expect(execution.abandon).toHaveBeenCalledWith('capture')
        expect(execution.uncertain).not.toHaveBeenCalled()
      }
    } finally {
      await native.close()
    }
  })
  it('tracks only proven owned modes and invalidates uncertain or stale changes', async () => {
    const native = await createHeadlessNativeAuthority({ ...input, knownNewThreadDefault: true })
    const request = native.authority.nativeRequest!
    const mode = native.authority.confirmedWorkMode!
    await request('thread/start', {}, async () => ({ thread: { id: 'owned' } }))
    expect(mode('owned')).toBe('default')
    expect(mode('external')).toBeUndefined()
    await request('turn/start', { threadId: 'owned', collaborationMode: { mode: 'plan' } }, async () => ({}))
    expect(mode('owned')).toBe('plan')
    await expect(request('turn/start', { threadId: 'owned' }, async () => {
      throw new Error('failed')
    }))
      .rejects.toThrow('failed')
    expect(mode('owned')).toBeUndefined()
    native.authority.notification!('thread/settings/updated', {
      threadId: 'owned',
      threadSettings: { collaborationMode: { mode: 'default' } },
    })
    expect(mode('owned')).toBe('default')
    let finish!: () => void
    const pending = request(
      'turn/start',
      { threadId: 'owned', collaborationMode: { mode: 'plan' } },
      () =>
        new Promise(resolve => {
          finish = () => resolve({})
        }),
    )
    await vi.waitFor(() => expect(finish).toBeDefined())
    expect(mode('owned')).toBeUndefined()
    native.authority.notification!('thread/settings/updated', {
      threadId: 'owned',
      threadSettings: { collaborationMode: { mode: 'default' } },
    })
    finish()
    await pending
    expect(mode('owned')).toBeUndefined()
    native.authority.notification!('thread/settings/updated', {
      threadId: 'owned',
      threadSettings: { collaborationMode: { mode: 'default' } },
    })
    expect(mode('owned')).toBe('default')
    await request('thread/resume', { threadId: 'owned' }, async () => ({}))
    expect(mode('owned')).toBeUndefined()
    await request('thread/resume', { threadId: 'owned' }, async () => ({
      thread: { id: 'owned' },
      collaborationMode: { mode: 'plan' },
    }))
    expect(mode('owned')).toBe('plan')
    await request('thread/resume', { threadId: 'owned' }, async () => ({
      thread: { id: 'other' },
      collaborationMode: { mode: 'default' },
    }))
    expect(mode('owned')).toBeUndefined()
    native.authority.notification!('thread/closed', { threadId: 'owned' })
    expect(mode('owned')).toBeUndefined()
    await native.close()
    const unknownVersion = await createHeadlessNativeAuthority(input)
    await unknownVersion.authority.nativeRequest!('thread/start', {}, async () => ({ thread: { id: 'thread' } }))
    expect(unknownVersion.authority.confirmedWorkMode!('thread')).toBeUndefined()
    let finishDefault!: () => void
    const changingDefault = unknownVersion.authority.nativeRequest!(
      'turn/start',
      { threadId: 'thread', collaborationMode: { mode: 'default' } },
      () =>
        new Promise(resolve => {
          finishDefault = () => resolve({})
        }),
    )
    await vi.waitFor(() => expect(finishDefault).toBeDefined())
    unknownVersion.authority.notification!('thread/settings/updated', {
      threadId: 'thread',
      threadSettings: { collaborationMode: { mode: 'default' } },
    })
    finishDefault()
    await changingDefault
    expect(unknownVersion.authority.confirmedWorkMode!('thread')).toBe('default')
    await unknownVersion.authority.nativeRequest!('thread/resume', { threadId: 'thread' }, async () => ({}))
    expect(unknownVersion.authority.confirmedWorkMode!('thread')).toBeUndefined()
    await unknownVersion.authority.nativeRequest!(
      'turn/start',
      { threadId: 'thread', collaborationMode: { mode: 'default' } },
      async () => ({}),
    )
    expect(unknownVersion.authority.confirmedWorkMode!('thread')).toBe('default')
    await unknownVersion.authority.nativeRequest!('thread/resume', { threadId: 'thread' }, async () => ({}))
    expect(unknownVersion.authority.confirmedWorkMode!('thread')).toBeUndefined()
    await unknownVersion.close()
  })
})
