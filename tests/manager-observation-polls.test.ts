import { expect, it, vi } from 'vitest'
import { ManagerObservationPolls } from '../packages/cli/src/cli/manager-observation-polls.js'

it('lets a browser check an outstanding subscription without occupying a connection', async () => {
  vi.useFakeTimers()
  const polls = new ManagerObservationPolls()
  let finish!: () => void
  const pending = new Promise<void>(resolve => finish = resolve)
  const start = vi.fn(async () => {
    await pending
    return 'changed'
  })
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      expect(await polls.poll('watch', 'original', start, true)).toEqual({ status: 'pending' })
    }
    expect(vi.getTimerCount()).toBe(0)
    await expect(polls.poll('watch', 'different', start, true)).rejects.toThrow('manager-observation-unavailable')
    finish()
    await vi.advanceTimersByTimeAsync(0)
    expect(await polls.poll('watch', 'original', start, true)).toEqual({ status: 'complete', value: 'changed' })
    expect(start).toHaveBeenCalledOnce()
  } finally {
    finish()
    polls.close()
    vi.useRealTimers()
  }
  await expect(polls.poll('watch', 'original', start, true)).rejects.toThrow('manager-observation-unavailable')
})

it('yields a browser connection without starting the owner observation twice', async () => {
  vi.useFakeTimers()
  let finish!: (value: unknown) => void
  const pending = new Promise<unknown>(resolve => {
    finish = resolve
  })
  const start = vi.fn(async () => await pending)
  const polls = new ManagerObservationPolls(50)
  try {
    const first = polls.poll('request', 'payload', start)
    await vi.advanceTimersByTimeAsync(50)
    expect(await first).toEqual({ status: 'pending' })
    const second = polls.poll('request', 'payload', start)
    expect(start).toHaveBeenCalledOnce()
    await expect(polls.poll('request', 'different', start)).rejects.toThrow('manager-observation-unavailable')
    finish({ status: 'ok' })
    expect(await second).toEqual({ status: 'complete', value: { status: 'ok' } })
    expect(await polls.poll('request', 'payload', start)).toEqual({ status: 'complete', value: { status: 'ok' } })
    expect(start).toHaveBeenCalledOnce()
  } finally {
    finish(undefined)
    polls.close()
    vi.useRealTimers()
  }
})
