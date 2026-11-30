import { expect, it, vi } from 'vitest'
import { reserveQuiescedManagerLifecycle } from '../packages/cli/src/cli/service-owner-lifecycle-quiescence.js'

function fixture() {
  const managers = { isCurrent: vi.fn(() => true), release: vi.fn(() => true), fence: vi.fn() }
  const managed = {
    isCurrent: vi.fn(() => true),
    resume: vi.fn(() => true),
    cancel: vi.fn(() => true),
    fence: vi.fn(),
  }
  const quiesce = vi.fn(async () => managers)
  const reserveTransition = vi.fn(async () => managed)
  return { managers, managed, quiesce, reserveTransition }
}

it('holds Web admission until the native lifecycle completes', async () => {
  const f = fixture()
  const reservation = await reserveQuiescedManagerLifecycle({
    quiesce: f.quiesce,
    managedUI: { reserveTransition: f.reserveTransition } as never,
  })
  expect(reservation.isCurrent()).toBe(true)
  expect(f.managers.release).not.toHaveBeenCalled()
  expect(await reservation.finish()).toBe(true)
  expect(f.managed.resume).toHaveBeenCalledOnce()
  expect(f.managers.release).toHaveBeenCalledOnce()
})

it('keeps Web fenced when managed-service adoption is not confirmed', async () => {
  const f = fixture()
  f.managed.resume.mockReturnValue(false)
  const reservation = await reserveQuiescedManagerLifecycle({
    quiesce: f.quiesce,
    managedUI: { reserveTransition: f.reserveTransition } as never,
  })
  expect(await reservation.finish()).toBe(false)
  expect(f.managers.release).not.toHaveBeenCalled()
  expect(f.managers.fence).toHaveBeenCalledOnce()
  expect(f.managed.fence).toHaveBeenCalledOnce()
})

it('releases the retired Web cohort when the managed-service fence cannot be acquired', async () => {
  const f = fixture()
  f.reserveTransition.mockRejectedValue(new Error('unavailable'))
  await expect(reserveQuiescedManagerLifecycle({
    quiesce: f.quiesce,
    managedUI: { reserveTransition: f.reserveTransition } as never,
  })).rejects.toThrow('unavailable')
  expect(f.managers.release).toHaveBeenCalledOnce()
})
