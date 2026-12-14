import { expect, it, vi } from 'vitest'
import { createNativeSubmissionCdpAuthority } from '../packages/cli/src/launcher/native-submission-cdp-channel.js'
import { nativeEditableTurnReader } from '../packages/cli/src/launcher/native-editable-turn.js'
import { nativeInterruptedTurnReader } from '../packages/cli/src/launcher/native-interrupted-turn.js'
import type { NativeSubmissionController } from '../packages/cli/src/launcher/native-submission-controller.js'
import { harness } from './fixtures/native-submission-channel-harness.js'

it('composes the terminal edit reader with exact CDP owner fences and separate Resume metadata', async () => {
  const control = {
    nativeRequest: vi.fn(async () => ({ data: [{ id: 'latest', status: 'completed' }] })),
    isThreadIdle: vi.fn(async () => true),
  }
  const read = nativeEditableTurnReader(control)
  const authority = createNativeSubmissionCdpAuthority({
    catalog: async () => [],
    isThreadIdle: control.isThreadIdle,
    readEditableTurn: read,
    readInterruptedTurn: nativeInterruptedTurnReader(control),
  })
  authority.bindController({ releaseScope: vi.fn(async () => undefined) } as unknown as NativeSubmissionController)
  const h = await harness({ authority })
  const source = { ...h.draft, composerId: 'main', threadId: 'source' }
  h.setLive(source)
  try {
    expect(await authority.runtime.readEditableTurn?.(source)).toBe('latest')
    expect(await authority.runtime.readInterruptedTurn?.(source)).toBeUndefined()
    control.nativeRequest.mockResolvedValueOnce({
      data: [{ id: 'newer', status: 'completed' }, { id: 'latest', status: 'completed' }],
    })
    expect(await authority.runtime.readEditableTurn?.(source, 'latest')).toBe('latest')
    expect(control.nativeRequest).toHaveBeenLastCalledWith('thread/turns/list', {
      threadId: 'source',
      limit: 100,
      sortDirection: 'desc',
      itemsView: 'notLoaded',
      itemSnapshot: 'latest',
    })
    control.nativeRequest.mockClear()
    h.setLive({ ...source, composerId: 'other' })
    expect(await authority.runtime.readEditableTurn?.(source)).toBeUndefined()
    expect(control.nativeRequest).not.toHaveBeenCalled()
    h.setLive(source)
    control.nativeRequest.mockImplementationOnce(async () => {
      h.setLive({ ...source, navigationGeneration: source.navigationGeneration + 1 })
      return { data: [{ id: 'latest', status: 'completed' }] }
    })
    expect(await authority.runtime.readEditableTurn?.(source)).toBeUndefined()
    h.setLive(source)
    control.isThreadIdle.mockResolvedValueOnce(false)
    control.nativeRequest.mockClear()
    expect(await authority.runtime.readEditableTurn?.(source)).toBeUndefined()
    expect(control.nativeRequest).not.toHaveBeenCalled()
  } finally {
    await h.installed.dispose()
  }
})

it('keeps edit admission unavailable when no terminal metadata reader is composed', async () => {
  const h = await harness()
  const source = { ...h.draft, threadId: 'source' }
  h.setLive(source)
  try {
    expect(await h.authority.runtime.readEditableTurn?.(source)).toBeUndefined()
  } finally {
    await h.installed.dispose()
  }
})
