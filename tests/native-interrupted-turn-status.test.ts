import { JSDOM } from 'jsdom'
import { expect, it, vi } from 'vitest'
import { NativeProviderTurnStatus } from '../packages/cli/src/renderer/native-provider-turn-status.js'

it('refreshes stopped-turn metadata without reading messages and fences navigation/status changes', async () => {
  const dom = new JSDOM('<main></main>')
  let thread = 'thread'
  let status = 'idle'
  let turnStatus = 'interrupted'
  const readLatestTurn = vi.fn(async () => ({ data: [{ id: 'stopped', status: turnStatus }] }))
  const publish = vi.fn()
  const tracker = new NativeProviderTurnStatus({
    disposed: () => false,
    composer: () => dom.window.document.querySelector('main')!,
    scope: () => ({
      targetId: 'target',
      rendererGeneration: 'renderer',
      navigationGeneration: 1,
      composerId: 'composer',
      threadId: thread,
    }),
    navigation: () => 1,
    current: () => true,
    read: async () => ({ thread: { id: thread, status: { type: status } } }),
    readLatestTurn,
    publish,
    refreshSelection: async () => {},
  })
  try {
    tracker.busy = true
    expect(await tracker.refreshInterrupted('thread')).toBe('stopped')
    expect(tracker.busy).toBe(false)
    status = 'active'
    expect(await tracker.refreshInterrupted('thread')).toBeUndefined()
    status = 'idle'
    turnStatus = 'completed'
    expect(await tracker.refreshInterrupted('thread')).toBeUndefined()
    expect(await tracker.refreshEditable('thread')).toBe('stopped')
    turnStatus = 'failed'
    expect(await tracker.refreshEditable('thread')).toBe('stopped')
    turnStatus = 'inProgress'
    expect(await tracker.refreshEditable('thread')).toBeUndefined()
    turnStatus = 'interrupted'
    readLatestTurn.mockImplementationOnce(async () => {
      thread = 'other'
      return { data: [{ id: 'stopped', status: 'interrupted' }] }
    })
    expect(await tracker.refreshInterrupted('thread')).toBeUndefined()
    expect(publish).toHaveBeenCalledTimes(3)
  } finally {
    tracker.clearRetry()
    dom.window.close()
  }
})
