import { describe, expect, it } from 'vitest'
import { LocalExecutionPolicy } from '../packages/cli/src/providers/local-execution-policy.js'

const thread = { id: 'one', model: 'model', modelProvider: 'provider', cwd: '/work' }
const native = {
  thread,
  model: 'model',
  modelProvider: 'provider',
  cwd: '/work',
  approvalPolicy: 'never',
  sandbox: { type: 'readOnly', networkAccess: false },
}
const settings = (policy: LocalExecutionPolicy, threadId: string, fields: Record<string, unknown>) =>
  policy.notification('thread/settings/updated', { threadId, threadSettings: { ...native, ...fields } })

describe('connection-owned execution policy evidence', () => {
  it('binds readback to one session, workspace, model, and connection; never equates approval with execution scope', () => {
    const policy = new LocalExecutionPolicy('provider')
    policy.response(native, policy.revision())
    expect(policy.read(thread).executionPolicy).toMatchObject({
      access: 'observed',
      scope: 'read-only',
      approval: 'never',
      networkAccess: false,
    })
    for (const other of [{ id: 'two' }, { model: 'different' }, { cwd: '/other' }, { status: { type: 'notLoaded' } }]) {
      expect(policy.read({ ...thread, ...other })).toEqual({})
    }
    expect(new LocalExecutionPolicy('provider').read(thread)).toEqual({})
    policy.clear()
    expect(policy.read(thread)).toEqual({})
  })

  it('shows an actual newer settings notification instead of an older start response, including during a turn', () => {
    const policy = new LocalExecutionPolicy('provider')
    const started = policy.revision()
    settings(policy, 'one', {
      sandboxPolicy: { type: 'workspaceWrite', writableRoots: ['/private'], networkAccess: false },
      approvalPolicy: 'on-request',
      approvalsReviewer: 'auto_review',
      activePermissionProfile: { id: 'private-name' },
    })
    policy.response(native, started)
    expect(policy.read({ ...thread, status: { type: 'active' } }).executionPolicy).toEqual({
      contract: 'cordisx.platform-execution-policy/v1',
      schemaVersion: 1,
      access: 'observed',
      scope: 'workspace-write',
      approval: 'on-request',
      reviewer: 'auto-review',
      networkAccess: false,
      namedProfile: true,
      profileKind: 'custom',
    })
    settings(policy, 'one', {
      sandboxPolicy: { type: 'externalSandbox' },
      approvalPolicy: { granular: { rules: false } },
    })
    expect(policy.read(thread).executionPolicy).toMatchObject({ scope: 'custom', approval: 'custom' })
  })

  it('drops missing, foreign, retired or unrecognized evidence and does not reuse a previous projection', () => {
    const policy = new LocalExecutionPolicy('provider')
    for (
      const fields of [{ modelProvider: 'foreign' }, { approvalPolicy: 'unexpected' }, { sandboxPolicy: undefined }]
    ) {
      policy.response(native, policy.revision())
      settings(policy, 'one', { sandboxPolicy: native.sandbox, ...fields })
      expect(policy.read(thread)).toEqual({})
    }
    policy.response(native, policy.revision())
    policy.notification('thread/closed', { threadId: 'one' })
    expect(policy.read(thread)).toEqual({})
    policy.response({ ...native, cwd: '/different' }, policy.revision())
    expect(policy.read(thread)).toEqual({})
  })
  it('invalidates a review when a turn starts during a read and retains the last actual settings observation', () => {
    const policy = new LocalExecutionPolicy('provider')
    policy.response(native, policy.revision())
    const idle = { ...thread, status: { type: 'idle' } }
    const previous = policy.read(idle, true).executionPolicy!.review!.observationId
    const started = policy.revision(), settingsRevision = policy.settingsRevision('one')
    policy.notification('turn/started', { threadId: 'one', turn: { id: 'turn' } })
    expect(policy.matches('one', previous)).toBe(false)
    expect(policy.settingsRevision('one')).toBe(settingsRevision)
    expect(policy.read(idle, true, started).executionPolicy?.review).toBeUndefined()
    expect(policy.read(idle, true, started).executionPolicy?.scope).toBe('read-only')
    const another = policy.read(idle, true).executionPolicy!.review!.observationId
    policy.notification('thread/status/changed', { threadId: 'one', status: { type: 'active' } })
    expect(policy.matches('one', another)).toBe(false)
    policy.notification('thread/status/changed', { threadId: 'one', status: { type: 'notLoaded' } })
    expect(policy.read(idle, true)).toEqual({})
  })
})

it('offers recovery on older catalogs only with positive exact workspace, native provider and session evidence', async () => {
  const { nativeActiveSession } = await import('../packages/cli/src/providers/local-session-summary.js')
  const id = 'session-under-test', cwd = '/synthetic'
  const session = {
    ref: { providerId: 'alias', remoteSessionId: id },
    cwd,
  } as import('../packages/cli/src/platform-contracts.js').CordisXSessionSummary
  const rpc = (row: unknown) =>
    ({
      request: async (method: string, params: Record<string, unknown>) => {
        expect(method).toBe('thread/list')
        expect(params).toMatchObject({ archived: false, includedThreadIds: [id], cwd, modelProviders: ['native'] })
        return { data: [row] }
      },
    }) as unknown as import('../packages/cli/src/providers/codex-app-server.js').CodexAppServerRpc
  const exact = { id, cwd, modelProvider: 'native' }
  expect(await nativeActiveSession(rpc(exact), session, 'native')).toBe(true)
  for (
    const mismatch of [
      { ...exact, id: 'other' },
      { ...exact, cwd: '/other' },
      { ...exact, modelProvider: 'other' },
      null,
    ]
  ) {
    expect(await nativeActiveSession(rpc(mismatch), session, 'native')).toBe(false)
  }
})
