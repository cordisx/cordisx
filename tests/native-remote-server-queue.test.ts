import { describe, expect, it } from 'vitest'
import { nativeRemoteUnmarkedGuard } from '../packages/cli/src/launcher/native-remote-provider-source.js'
import { harness } from './fixtures/native-intermediary-harness.js'

describe('remote service server-queue fences', () => {
  it('rejects unmarked server-queue writes for a remote provider but preserves local and official queues', async () => {
    const h = await harness()
    h.server.bindUnmarkedProviderGuard(nativeRemoteUnmarkedGuard({
      localSource: id => id === 'configured' ? 'config' : undefined,
      readThreadProvider: async id => id === 'official' ? 'openai' : id === 'local' ? 'configured' : 'remote',
    }))
    try {
      for (const method of ['thread/queue/add', 'thread/queue/update', 'thread/queue/start']) {
        for (const threadId of ['remote-aiden', 'remote-other']) {
          const id = `${method}:${threadId}`
          h.send({ id, method, params: { threadId, queuedSubmissionId: 'queue-id', input: [] } })
          expect(JSON.parse(await h.read())).toMatchObject({
            id,
            error: { message: expect.stringContaining('exact Send authorization') },
          })
        }
        for (const threadId of ['official', 'local']) {
          const id = `${method}:${threadId}`
          h.send({ id, method, params: { threadId, queuedSubmissionId: 'queue-id', input: [] } })
          expect(JSON.parse(await h.read())).toMatchObject({ id, result: { method, received: { threadId } } })
        }
      }
      h.send({ id: 'cancel', method: 'thread/queue/delete', params: { threadId: 'remote-aiden' } })
      expect(JSON.parse(await h.read())).toMatchObject({ id: 'cancel', result: { method: 'thread/queue/delete' } })
    } finally {
      await h.close()
    }
  })
})
