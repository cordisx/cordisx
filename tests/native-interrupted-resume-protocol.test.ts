import { describe, expect, it } from 'vitest'
import { harness } from './fixtures/native-intermediary-harness.js'

describe('native interrupted Resume protocol', () => {
  it('derives Resume authorization witness only from an exact empty native Resume request', async () => {
    const h = await harness()
    try {
      h.send({
        id: 'bind',
        method: 'thread/resume',
        params: { threadId: 'managed-thread', modelProvider: 'provider-b', model: 'model-b' },
      })
      expect(JSON.parse(await h.read())).toMatchObject({ id: 'bind', result: { thread: { id: 'managed-thread' } } })
      for (
        const [id, params, witness] of [
          ['resume', { turnTrigger: 'resume_interrupted_task', input: [] }, true],
          [
            'prompt',
            { turnTrigger: 'resume_interrupted_task', input: [{ type: 'text', text: 'synthetic' }] },
            undefined,
          ],
          ['automatic', { turnTrigger: 'app_update_resume', input: [] }, undefined],
          ['missing', { turnTrigger: 'resume_interrupted_task' }, undefined],
          ['tool-output', { turnTrigger: 'resume_interrupted_task', input: [], toolOutput: {} }, undefined],
          ['response-items', { turnTrigger: 'resume_interrupted_task', input: [], responseItems: [] }, undefined],
        ] as const
      ) {
        h.send({
          id,
          method: 'turn/start',
          params: {
            threadId: 'managed-thread',
            ...params,
            config: { 'cordisx.operation_token': 'allowed-operation-token' },
          },
        })
        expect(JSON.parse(await h.read())).toMatchObject({ id, result: { method: 'turn/start' } })
        expect(h.consume.mock.calls.at(-1)?.[0]).toMatchObject({ requestId: id })
        expect((h.consume.mock.calls.at(-1)?.[0] as { resumeInterrupted?: boolean }).resumeInterrupted).toBe(witness)
      }
    } finally {
      await h.close()
    }
  })
})
