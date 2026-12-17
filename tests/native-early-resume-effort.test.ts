import { expect, it, vi } from 'vitest'
import { preserveNativeResumeEffort } from '../packages/cli/assets/launcher/native-managed-resume.mjs'

it.each(['high', 'low'])(
  'retains %s before optional managed preparation or lifecycle tracking',
  async reasoningEffort => {
    const request = {
      id: 1,
      method: 'thread/resume',
      params: { threadId: 'thread', model: null, modelProvider: null, reasoningEffort: null },
    }
    const read = vi.fn(async () => ({
      thread: { id: 'thread', model: 'model', modelProvider: 'aiden', reasoningEffort, status: { type: 'notLoaded' } },
    }))
    expect(await preserveNativeResumeEffort(request, read)).toEqual({
      ...request,
      params: { ...request.params, reasoningEffort, config: { model_reasoning_effort: reasoningEffort } },
    })
    expect(request.params.reasoningEffort).toBe(null)
  },
)

it('preserves reasoning effort when params.path matches thread.path', async () => {
  const path = '/persisted/rollout-thread.jsonl'
  const request = {
    id: 1,
    method: 'thread/resume',
    params: { threadId: 'thread', path, model: null, modelProvider: null, reasoningEffort: null },
  }
  const read = vi.fn(async () => ({
    thread: {
      id: 'thread',
      path,
      model: 'model',
      modelProvider: 'aiden',
      reasoningEffort: 'high',
      status: { type: 'notLoaded' },
    },
  }))
  expect(await preserveNativeResumeEffort(request, read)).toEqual({
    ...request,
    params: { ...request.params, reasoningEffort: 'high', config: { model_reasoning_effort: 'high' } },
  })
})

it.each([{ reasoningEffort: 'low' }, { model: 'other' }, { modelProvider: 'other' }, { path: '/other' }, {
  history: [],
}, { config: { model_reasoning_effort: 'low' } }])(
  'retains explicit native selections and history scope',
  async patch => {
    const request = { id: 1, method: 'thread/resume', params: { threadId: 'thread', ...patch } }
    expect(
      await preserveNativeResumeEffort(
        request,
        async () => ({
          thread: {
            id: 'thread',
            model: 'model',
            modelProvider: 'aiden',
            reasoningEffort: 'high',
            status: { type: 'notLoaded' },
          },
        }),
      ),
    ).toBe(request)
  },
)
