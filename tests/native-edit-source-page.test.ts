import { expect, it, vi } from 'vitest'
import { readNativeEditTurn } from '../packages/cli/src/renderer/native-model-provider-page.js'

it('reads the selected historical edit source by bounded cursor lookup rather than replacing the latest message', async () => {
  const request = vi.fn().mockResolvedValueOnce({ data: [{ id: 'latest' }], nextCursor: 'older' })
    .mockResolvedValueOnce({ data: [{ id: 'selected', status: 'completed', items: [{ type: 'userMessage' }] }] })
  expect(await readNativeEditTurn({ request }, 'source', 'selected')).toEqual({
    data: [{ id: 'selected', status: 'completed', items: [{ type: 'userMessage' }] }],
  })
  expect(request.mock.calls[1]![1]).toMatchObject({ threadId: 'source', cursor: 'older', itemsView: 'full' })
})

it('uses metadata-only source lookup for settled admission', async () => {
  const request = vi.fn(async () => ({ data: [{ id: 'selected', status: 'interrupted' }] }))
  expect(await readNativeEditTurn({ request }, 'source', 'selected', true)).toBeDefined()
  expect(request).toHaveBeenCalledWith('thread/turns/list', expect.objectContaining({ itemsView: 'notLoaded' }))
})

it.each([
  { data: [{ id: 'duplicate' }, { id: 'duplicate' }] },
  { data: [{ id: '' }] },
  { data: Array.from({ length: 101 }, (_, n) => ({ id: String(n) })) },
  { data: null },
])('fails closed on malformed edit pages', async page => {
  expect(await readNativeEditTurn({ request: async () => page }, 'source', 'selected')).toBeUndefined()
})

it('does not loop a cursor or accept malformed selected IDs', async () => {
  const request = vi.fn().mockResolvedValueOnce({ data: [{ id: 'one' }], nextCursor: 'same' })
    .mockResolvedValueOnce({ data: [{ id: 'two' }], nextCursor: 'same' })
  expect(await readNativeEditTurn({ request }, 'source', 'absent')).toBeUndefined()
  expect(request).toHaveBeenCalledTimes(2)
  expect(await readNativeEditTurn({ request }, 'source', 'bad' + String.fromCharCode(0))).toBeUndefined()
  expect(request).toHaveBeenCalledTimes(2)
})
