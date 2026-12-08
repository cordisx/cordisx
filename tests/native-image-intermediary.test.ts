import { expect, it } from 'vitest'
import { harness } from './fixtures/native-intermediary-harness.js'

it('does not dispatch an unmarked image when the current model cannot admit it', async () => {
  const h = await harness()
  try {
    h.server.bindUnmarkedImageGuard(async () => false)
    h.send({
      id: 'unmarked-image',
      method: 'turn/start',
      params: {
        threadId: 'thread',
        model: 'model-b',
        input: [{ type: 'localImage', path: '/synthetic/image.png' }],
      },
    })
    expect(JSON.parse(await h.read())).toMatchObject({
      id: 'unmarked-image',
      error: { data: { code: 'CX-SEND-IMAGE' } },
    })
  } finally {
    await h.close()
  }
})

it('passes an allowed unmarked image through without altering its input', async () => {
  const h = await harness()
  try {
    h.server.bindUnmarkedImageGuard(async () => true)
    const input = [{ type: 'localImage', path: '/synthetic/image.png' }]
    h.send({ id: 'allowed-image', method: 'turn/start', params: { threadId: 'thread', model: 'model-b', input } })
    expect(JSON.parse(await h.read()).result.received.input).toEqual(input)
  } finally {
    await h.close()
  }
})

it('rejects inconsistent native model selectors before an image can be forwarded', async () => {
  const h = await harness()
  try {
    h.server.bindUnmarkedImageGuard(async () => true)
    h.send({
      id: 'changed-image',
      method: 'turn/start',
      params: {
        threadId: 'thread',
        model: 'model-b',
        collaborationMode: { settings: { model: 'other' } },
        input: [{ type: 'localImage', path: '/synthetic/image.png' }],
      },
    })
    expect(JSON.parse(await h.read())).toMatchObject({
      id: 'changed-image',
      error: { data: { code: 'CX-SEND-IMAGE' } },
    })
  } finally {
    await h.close()
  }
})

it('binds the presence of an image to the final marked authorization', async () => {
  const h = await harness()
  try {
    h.send({
      id: 'image-thread',
      method: 'thread/start',
      params: { config: { 'cordisx.operation_token': 'allowed-operation-token' } },
    })
    expect(JSON.parse(await h.read()).result.thread.id).toBe('created-thread')
    h.authorize.mockResolvedValueOnce('image-unavailable' as never)
    h.send({
      id: 'image-turn',
      method: 'turn/start',
      params: {
        threadId: 'created-thread',
        input: [{ type: 'localImage', path: '/synthetic/image.png' }],
        config: { 'cordisx.operation_token': 'allowed-operation-token' },
      },
    })
    expect(JSON.parse(await h.read())).toMatchObject({ id: 'image-turn', error: { data: { code: 'CX-SEND-IMAGE' } } })
    expect(h.authorize).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'image-turn', hasImage: true }))
    expect(h.complete).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'image-turn', succeeded: false }))
  } finally {
    await h.close()
  }
})
