import { expect, it, vi } from 'vitest'
import {
  nativeEditableTurnReader,
  nativeEditableTurnStatuses,
  readNativeEditableTurn,
  scopedNativeEditableTurnReader,
} from '../packages/cli/src/launcher/native-editable-turn.js'
import { readNativeInterruptedTurn } from '../packages/cli/src/launcher/native-interrupted-turn.js'
import { threadScope } from './fixtures/native-submission-controller-harness.js'

it.each(nativeEditableTurnStatuses)('reads latest %s metadata without widening Resume', async status => {
  const request = vi.fn(async () => ({ data: [{ id: 'latest', status }] }))
  const idle = vi.fn(async () => true)
  expect(await readNativeEditableTurn('thread', request, idle)).toBe('latest')
  expect(request).toHaveBeenCalledExactlyOnceWith('thread/turns/list', {
    threadId: 'thread',
    limit: 1,
    sortDirection: 'desc',
    itemsView: 'notLoaded',
    itemSnapshot: 'latest',
  })
  expect(idle).toHaveBeenCalledTimes(2)
  expect(await readNativeInterruptedTurn('thread', request, idle))
    .toBe(status === 'interrupted' ? 'latest' : undefined)
})

it.each(['inProgress', 'unknown', undefined])('rejects latest nonterminal %s metadata', async status => {
  expect(await readNativeEditableTurn('thread', async () => ({ data: [{ id: 'latest', status }] }), async () => true))
    .toBeUndefined()
})

it.each([
  null,
  {},
  { data: [] },
  { data: [null] },
  { data: [{ id: '', status: 'completed' }] },
  {
    data: [{ id: 'latest', status: 'completed' }, { id: 'older', status: 'completed' }],
  },
  { data: [{ id: 'bad\nturn', status: 'completed' }] },
  {
    data: [{ id: 'x'.repeat(513), status: 'completed' }],
  },
])('rejects malformed or ambiguous latest metadata %j', async page => {
  expect(await readNativeEditableTurn('thread', async () => page, async () => true)).toBeUndefined()
})

it('fences busy sources on both sides and does not read malformed thread ids', async () => {
  const request = vi.fn(async () => ({ data: [{ id: 'latest', status: 'completed' }] }))
  expect(await readNativeEditableTurn('thread', request, async () => false)).toBeUndefined()
  expect(await readNativeEditableTurn('bad\nthread', request, async () => true)).toBeUndefined()
  expect(request).not.toHaveBeenCalled()
  const idle = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false)
  expect(await readNativeEditableTurn('thread', request, idle)).toBeUndefined()
})

it('binds native control methods and fences the reader to the exact idle document', async () => {
  const control = {
    turnId: 'latest',
    async nativeRequest() {
      return { data: [{ id: this.turnId, status: 'failed' }] }
    },
    async isThreadIdle() {
      return this.turnId === 'latest'
    },
  }
  const read = nativeEditableTurnReader(control)
  const runtime = { revalidate: vi.fn(async () => true) }
  const scoped = scopedNativeEditableTurnReader(runtime, read)
  expect(await scoped(threadScope)).toBe('latest')
  expect(runtime.revalidate).toHaveBeenCalledTimes(2)
  runtime.revalidate.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
  expect(await scoped(threadScope)).toBeUndefined()
  expect(await scopedNativeEditableTurnReader(runtime, undefined)(threadScope)).toBeUndefined()
  expect(await scoped({ ...threadScope, threadId: undefined } as any)).toBeUndefined()
})

it('fails closed on metadata errors, malformed scoped results and document probe errors', async () => {
  const fail = async (): Promise<never> => {
    throw new Error('unavailable')
  }
  expect(await readNativeEditableTurn('thread', fail, async () => true)).toBeUndefined()
  expect(await readNativeEditableTurn('thread', async () => ({}), fail)).toBeUndefined()
  expect(await scopedNativeEditableTurnReader({ revalidate: fail }, async () => 'latest')(threadScope))
    .toBeUndefined()
  expect(await scopedNativeEditableTurnReader({ revalidate: async () => true }, async () => 'bad\nturn')(threadScope))
    .toBeUndefined()
})

it('finds an exact historical terminal turn using metadata-only bounded cursor pages', async () => {
  const request = vi.fn()
    .mockResolvedValueOnce({ data: [{ id: 'latest', status: 'completed' }], nextCursor: 'older' })
    .mockResolvedValueOnce({ data: [{ id: 'selected', status: 'failed' }], nextCursor: null })
  const idle = vi.fn(async () => true)
  expect(await readNativeEditableTurn('thread', request, idle, 'selected')).toBe('selected')
  expect(request.mock.calls).toEqual([
    ['thread/turns/list', {
      threadId: 'thread',
      limit: 100,
      sortDirection: 'desc',
      itemsView: 'notLoaded',
      itemSnapshot: 'latest',
    }],
    ['thread/turns/list', {
      threadId: 'thread',
      limit: 100,
      sortDirection: 'desc',
      itemsView: 'notLoaded',
      itemSnapshot: 'latest',
      cursor: 'older',
    }],
  ])
  expect(idle).toHaveBeenCalledTimes(4)
})

it.each(['completed', 'interrupted', 'failed'])('admits exact selected %s turn with newer turns', async status => {
  const request = vi.fn(async () => ({ data: [{ id: 'newer', status: 'completed' }, { id: 'selected', status }] }))
  expect(await readNativeEditableTurn('thread', request, async () => true, 'selected')).toBe('selected')
})

it('rejects selected nonterminal or missing turns without selecting another terminal turn', async () => {
  const request = vi.fn(async () => ({
    data: [{ id: 'newer', status: 'completed' }, { id: 'selected', status: 'inProgress' }],
  }))
  expect(await readNativeEditableTurn('thread', request, async () => true, 'selected')).toBeUndefined()
  expect(await readNativeEditableTurn('thread', request, async () => true, 'missing')).toBeUndefined()
  expect(await readNativeEditableTurn('thread', request, async () => true, 'bad\nselected')).toBeUndefined()
  expect(request).toHaveBeenCalledTimes(2)
})

it.each(['cycle', 'duplicate', 'empty', 'oversized', 'bad-cursor'])('rejects %s history pages', async boundary => {
  const request = vi.fn().mockResolvedValueOnce({ data: [{ id: 'latest', status: 'completed' }], nextCursor: 'older' })
  request.mockResolvedValueOnce(
    boundary === 'cycle'
      ? { data: [{ id: 'other', status: 'completed' }], nextCursor: 'older' }
      : boundary === 'duplicate'
      ? { data: [{ id: 'latest', status: 'completed' }, { id: 'selected', status: 'completed' }] }
      : boundary === 'empty'
      ? { data: [], nextCursor: 'more' }
      : boundary === 'bad-cursor'
      ? { data: [{ id: 'selected', status: 'completed' }], nextCursor: 'bad\ncursor' }
      : { data: Array.from({ length: 101 }, (_, i) => ({ id: `turn-${i}`, status: 'completed' })) },
  )
  expect(await readNativeEditableTurn('thread', request, async () => true, 'selected')).toBeUndefined()
  expect(request).toHaveBeenCalledTimes(2)
})

it('caps historical scans at twenty metadata pages', async () => {
  let page = 0
  const request = vi.fn(async () => ({
    data: [{ id: `turn-${++page}`, status: 'completed' }],
    nextCursor: `page-${page}`,
  }))
  expect(await readNativeEditableTurn('thread', request, async () => true, 'missing')).toBeUndefined()
  expect(request).toHaveBeenCalledTimes(20)
})

it('stops before another page when the source becomes busy', async () => {
  const request = vi.fn(async () => ({ data: [{ id: 'latest', status: 'completed' }], nextCursor: 'older' }))
  const idle = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false)
  expect(await readNativeEditableTurn('thread', request, idle, 'selected')).toBeUndefined()
  expect(request).toHaveBeenCalledOnce()
})

it('passes exact selected ids through scoped readers and rejects mismatched results', async () => {
  const read = vi.fn(async () => 'selected')
  const runtime = { revalidate: vi.fn(async () => true) }
  expect(await scopedNativeEditableTurnReader(runtime, read)(threadScope, 'selected')).toBe('selected')
  expect(read).toHaveBeenCalledExactlyOnceWith(threadScope.threadId, 'selected')
  expect(await scopedNativeEditableTurnReader(runtime, read)(threadScope, 'other')).toBeUndefined()
})
