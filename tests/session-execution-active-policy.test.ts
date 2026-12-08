import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import type { CordisXPlatformResult, CordisXSessionProjection } from '../packages/cli/src/platform-contracts.js'
import type { CodexAppServerRpc } from '../packages/cli/src/providers/codex-app-server.js'
import { LocalExecutionPolicy } from '../packages/cli/src/providers/local-execution-policy.js'
import { LocalSessionExecutionReview } from '../packages/cli/src/providers/local-session-execution-review.js'

it('offers a verified next-turn policy during an active turn and confirms native settings', async () => {
  const ref = { providerId: 'synthetic-provider', remoteSessionId: 'synthetic-session' }
  const thread = { id: ref.remoteSessionId, model: 'synthetic-model', cwd: '/synthetic', status: { type: 'active' } }
  const policy = new LocalExecutionPolicy(ref.providerId)
  const initial = {
    modelProvider: ref.providerId,
    model: thread.model,
    cwd: thread.cwd,
    sandboxPolicy: { type: 'dangerFullAccess' },
    approvalPolicy: 'never',
    approvalsReviewer: 'user',
  }
  let notify: ((method: string, params: unknown) => void) | undefined
  const publish = (settings: Record<string, unknown>) => {
    const value = { threadId: thread.id, threadSettings: settings }
    policy.notification('thread/settings/updated', value)
    notify?.('thread/settings/updated', value)
  }
  publish(initial)
  const read = async () =>
    ({
      ok: true,
      value: {
        ref,
        state: 'active',
        cwd: thread.cwd,
        model: { providerId: ref.providerId, modelId: thread.model },
        executionPolicy: policy.read(thread, true).executionPolicy,
        turns: [{ state: 'in-progress' }],
      },
    }) as unknown as CordisXPlatformResult<CordisXSessionProjection>
  const request = vi.fn(async (_method: string, _params: unknown, _signal: unknown, beforeEffect: () => boolean) => {
    expect(beforeEffect()).toBe(true)
    publish({
      ...initial,
      sandboxPolicy: { type: 'readOnly' },
      approvalPolicy: 'on-request',
      activePermissionProfile: { id: ':read-only' },
    })
    return {}
  })
  const rpc = {
    request,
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
    subscribeNotifications: (listener: typeof notify) => {
      notify = listener
      return () => {
        notify = undefined
      }
    },
  } as unknown as CodexAppServerRpc
  const actor = new AbortController().signal
  const observationId = policy.read(thread, true).executionPolicy?.review?.observationId
  expect(observationId).toBeDefined()
  const get = { kind: 'get-session-execution-v1' as const, session: ref, observationId: observationId! }
  const owner = new LocalSessionExecutionReview(rpc, policy)
  const options = await owner.run(get, () => true, actor, read)
  expect(options.status).toBe('ready')
  if (options.status !== 'ready') throw Error('missing choices')
  const set = { ...get, kind: 'set-session-execution-v1' as const, choice: options.choices[0]!.id }
  expect(await owner.run(set, () => true, actor, read)).toEqual({ status: 'applied-for-next-turn' })
  expect(request).toHaveBeenCalledOnce()
  expect(request.mock.calls[0]?.[0]).toBe('thread/settings/update')
  expect(request.mock.calls[0]?.[1]).toEqual({
    threadId: thread.id,
    permissions: ':read-only',
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
  })
})
