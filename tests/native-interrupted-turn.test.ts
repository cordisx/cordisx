import { describe, expect, it, vi } from 'vitest'
import {
  nativeInterruptedTurnReader,
  readNativeInterruptedTurn,
  scopedNativeInterruptedTurnReader,
} from '../packages/cli/src/launcher/native-interrupted-turn.js'
import { threadScope } from './fixtures/native-submission-controller-harness.js'

describe('native interrupted turn metadata', () => {
  it('binds the native control reader and fences its result to an unchanged idle owner', async () => {
    const control = {
      value: 'turn',
      async nativeRequest() {
        return { data: [{ id: this.value, status: 'interrupted' }] }
      },
      async isThreadIdle() {
        return this.value === 'turn'
      },
    }
    const read = nativeInterruptedTurnReader(control)
    const runtime = { revalidate: vi.fn(async () => true) }
    expect(await scopedNativeInterruptedTurnReader(runtime, read)(threadScope)).toBe('turn')
    expect(runtime.revalidate).toHaveBeenCalledTimes(2)
    runtime.revalidate.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    expect(await scopedNativeInterruptedTurnReader(runtime, read)(threadScope)).toBeUndefined()
    expect(await scopedNativeInterruptedTurnReader(runtime, undefined)(threadScope)).toBeUndefined()
  })
  it('reads only latest turn metadata and checks idleness on both sides', async () => {
    const request = vi.fn(async () => ({ data: [{ id: 'turn', status: 'interrupted' }] }))
    const idle = vi.fn(async () => true)
    expect(await readNativeInterruptedTurn('thread', request, idle)).toBe('turn')
    expect(request).toHaveBeenCalledWith('thread/turns/list', {
      threadId: 'thread',
      limit: 1,
      sortDirection: 'desc',
      itemsView: 'notLoaded',
      itemSnapshot: 'latest',
    })
    expect(idle).toHaveBeenCalledTimes(2)
  })

  it.each(['inProgress', 'completed', 'failed', undefined])('rejects a latest %s turn', async status => {
    expect(
      await readNativeInterruptedTurn('thread', async () => ({ data: [{ id: 'turn', status }] }), async () => true),
    )
      .toBeUndefined()
  })

  it('does not read a busy thread and rejects a thread becoming active during the read', async () => {
    const request = vi.fn(async () => ({ data: [{ id: 'turn', status: 'interrupted' }] }))
    expect(await readNativeInterruptedTurn('thread', request, async () => false)).toBeUndefined()
    expect(request).not.toHaveBeenCalled()
    const idle = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    expect(await readNativeInterruptedTurn('thread', request, idle)).toBeUndefined()
  })

  it.each([null, {}, { data: [] }, { data: [{ id: '', status: 'interrupted' }] }, {
    data: [{ id: 'a', status: 'interrupted' }, { id: 'b', status: 'interrupted' }],
  }])('fails closed on malformed metadata %j', async page => {
    expect(await readNativeInterruptedTurn('thread', async () => page, async () => true)).toBeUndefined()
  })

  it('fails closed on native read errors', async () => {
    expect(
      await readNativeInterruptedTurn('thread', async () => {
        throw new Error('unavailable')
      }, async () => true),
    )
      .toBeUndefined()
  })
})
