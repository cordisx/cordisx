import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import type { CordisXPlatformResult, CordisXSessionProjection } from '../packages/cli/src/platform-contracts.js'
import type { CodexAppServerRpc } from '../packages/cli/src/providers/codex-app-server.js'
import { LocalExecutionPolicy } from '../packages/cli/src/providers/local-execution-policy.js'
import { readNativeExecutionChoices } from '../packages/cli/src/providers/local-execution-choices.js'
import { LocalSessionExecutionReview } from '../packages/cli/src/providers/local-session-execution-review.js'

it('derives only permitted profiles and approval/reviewer combinations from complete native catalogs', async () => {
  const rows = [{ id: ':workspace', allowed: true }, { id: ':danger-full-access', allowed: false }, {
    id: 'private',
    allowed: true,
  }]
  const requirements = {
    allowedApprovalPolicies: ['on-request'],
    allowedApprovalsReviewers: ['user'],
    allowedSandboxModes: ['workspace-write'],
  }
  const reader = (page: unknown, limits: unknown) => ({
    request: async <R>(m: string) => (m === 'configRequirements/read' ? limits : page) as R,
  })
  const choices = await readNativeExecutionChoices(
    reader({ data: rows, nextCursor: null }, { requirements }),
    '/workspace',
  )
  expect(choices.map(c => c.choice.labelKind)).toEqual(['ask-user'])
  expect(JSON.stringify(choices)).not.toContain('private')
  for (
    const page of [{ data: rows, nextCursor: 'next' }, {
      data: [...rows, { id: ':workspace', allowed: false }],
      nextCursor: null,
    }]
  ) {
    expect(await readNativeExecutionChoices(reader(page, { requirements }), '/workspace')).toEqual([])
  }
  expect(await readNativeExecutionChoices(reader({ data: rows, nextCursor: null }, {}), '/workspace')).toEqual([])
})

it('refuses active and foreign sessions, fences uncertain writes and reconciles fresh matching evidence without replay', async () => {
  const ref = { providerId: 'provider', remoteSessionId: 'one' },
    thread = { id: 'one', model: 'm', modelProvider: 'provider', cwd: '/cwd', status: { type: 'idle' } }
  const policy = new LocalExecutionPolicy('provider')
  const initial = {
    model: 'm',
    modelProvider: 'provider',
    cwd: '/cwd',
    sandboxPolicy: { type: 'readOnly' },
    approvalPolicy: 'never',
    approvalsReviewer: 'user',
  }
  const observe = (settings: unknown) =>
    policy.notification('thread/settings/updated', { threadId: 'one', threadSettings: settings })
  observe(initial)
  const current = () => policy.read(thread, true).executionPolicy!
  let running = true
  const read = async () =>
    ({
      ok: true,
      value: {
        ref,
        state: 'active',
        cwd: '/cwd',
        model: { providerId: 'provider', modelId: 'm' },
        executionPolicy: current(),
        turns: running ? [{ state: 'in-progress' }] : [],
      },
    }) as CordisXPlatformResult<CordisXSessionProjection>
  const request = vi.fn(async (_method: string, _params: unknown, _signal: unknown, beforeEffect: () => boolean) => {
    expect(beforeEffect()).toBe(true)
    throw Error('outcome-unknown')
  })
  const rpc = {
    executionChoices: async () => [{
      profile: ':read-only',
      approval: 'on-request',
      reviewer: 'user',
      choice: {
        id: randomUUID(),
        scope: 'read-only',
        labelKind: 'read-only',
        approval: 'on-request',
        reviewer: 'user',
      },
    }],
    request,
    subscribeNotifications: () => () => {},
  } as unknown as CodexAppServerRpc
  const owner = new LocalSessionExecutionReview(rpc, policy), actor = new AbortController().signal
  const get = {
    kind: 'get-session-execution-v1' as const,
    session: ref,
    observationId: current().review!.observationId,
  }
  expect((await owner.run(get, () => true, actor, read)).status).toBe('changed')
  running = false
  expect((await owner.run({ ...get, session: { ...ref, providerId: 'other' } }, () => true, actor, read)).status)
    .toBe('changed')
  const ready = await owner.run(get, () => true, actor, read)
  expect(ready.status).toBe('ready')
  if (ready.status !== 'ready') throw Error('missing options')
  const set = { ...get, kind: 'set-session-execution-v1' as const, choice: ready.choices[0]!.id }
  expect((await owner.run(set, () => true, new AbortController().signal, read)).status).toBe('changed')
  expect((await owner.run(set, () => true, actor, read)).status).toBe('unconfirmed')
  expect((await owner.run(set, () => true, actor, read)).status).toBe('unconfirmed')
  observe({ ...initial, approvalPolicy: 'on-request', activePermissionProfile: { id: ':read-only' } })
  expect((await owner.run({ ...get, observationId: current().review!.observationId }, () => true, actor, read)).status)
    .toBe('ready')
  expect(request).toHaveBeenCalledOnce()
})

it.each([
  { observedModel: 'source-model', retired: false, expected: 'applied-for-next-turn' },
  { observedModel: 'another-model', retired: false, expected: 'unconfirmed' },
  { observedModel: 'source-model', retired: true, expected: 'unconfirmed' },
])(
  'keeps source-model and renderer ownership during a policy acknowledgement ($observedModel, retired=$retired)',
  async ({
    observedModel,
    retired,
    expected,
  }) => {
    const session = { providerId: 'public-provider', remoteSessionId: 'test-native-session' }
    const thread = { id: session.remoteSessionId, model: 'source-model', cwd: '/synthetic', status: { type: 'idle' } }
    const policy = new LocalExecutionPolicy('native-provider')
    const settings = {
      modelProvider: 'native-provider',
      model: thread.model,
      cwd: thread.cwd,
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      sandboxPolicy: { type: 'readOnly' },
    }
    const actor = new AbortController()
    let observe: ((method: string, params: unknown) => void) | undefined
    function publish(value: typeof settings & { activePermissionProfile?: { id: string } }) {
      const params = { threadId: thread.id, threadSettings: value }
      policy.notification('thread/settings/updated', params)
      observe?.('thread/settings/updated', params)
    }
    publish(settings)
    const rpc = {
      executionChoices: async () => [{
        profile: ':read-only',
        approval: 'on-request',
        reviewer: 'user',
        choice: {
          id: randomUUID(),
          scope: 'read-only',
          labelKind: 'read-only',
          approval: 'on-request',
          reviewer: 'user',
        },
      }],
      subscribeNotifications: (listener: typeof observe) => {
        observe = listener
        return () => {
          observe = undefined
        }
      },
      request: vi.fn(async (_method: string, _params: unknown, _signal: unknown, dispatch: () => boolean) => {
        expect(dispatch()).toBe(true)
        publish({
          ...settings,
          model: observedModel,
          approvalPolicy: 'on-request',
          activePermissionProfile: { id: ':read-only' },
        })
        if (retired) actor.abort()
        return {}
      }),
    } as unknown as CodexAppServerRpc
    const owner = new LocalSessionExecutionReview(rpc, policy)
    const read = async () =>
      ({
        ok: true,
        value: {
          ref: session,
          state: 'active',
          cwd: thread.cwd,
          turns: [],
          model: { providerId: session.providerId, modelId: 'public-model-alias' },
          ...policy.read(thread, true),
        },
      }) as CordisXPlatformResult<CordisXSessionProjection>
    const get = {
      kind: 'get-session-execution-v1' as const,
      session,
      observationId: policy.read(thread, true).executionPolicy!.review!.observationId,
    }
    const offered = await owner.run(get, () => true, actor.signal, read)
    if (offered.status !== 'ready') throw Error('expected native choices')
    expect(
      await owner.run(
        { ...get, kind: 'set-session-execution-v1', choice: offered.choices[0]!.id },
        () => true,
        actor.signal,
        read,
      ),
    ).toEqual({ status: expected })
    expect(rpc.request).toHaveBeenCalledOnce()
  },
)
