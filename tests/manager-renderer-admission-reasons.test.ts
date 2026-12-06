import { randomBytes } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { ManagerRendererSessions } from '../packages/cli/src/cli/manager-renderer-sessions.js'

const id = () => randomBytes(32).toString('hex')
const gateway = { pid: 42, processStartedAt: 'fixture', instanceToken: id() }

function pending<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => resolve = done)
  return { promise, resolve }
}

function broker(input: Partial<ConstructorParameters<typeof ManagerRendererSessions>[0]> = {}) {
  return new ManagerRendererSessions({
    ownerCurrent: () => true,
    authenticateGateway: async () => true,
    profileId: 'fixture',
    ownerGeneration: 'generation',
    ...input,
  })
}

it('reports the exact active session limit and recovers only when an actual slot is released', async () => {
  const authority = broker()
  try {
    const pages = []
    for (let index = 0; index < 16; index++) {
      const browserSessionId = id()
      const handle = (await authority.open(gateway, browserSessionId))!
      pages.push({ gateway, browserSessionId, handle })
    }
    const seventeenth = id()
    expect(await authority.openResult(gateway, seventeenth)).toBe('renderer-capacity')
    expect(await authority.close(pages[0]!)).toBe(true)
    expect(await authority.openResult(gateway, pages[0]!.browserSessionId)).toBe('browser-identity-used')
    expect(await authority.open(gateway, seventeenth)).toBeDefined()
  } finally {
    authority.dispose()
  }
})

it('distinguishes a lost dispatched write from a failed resource release and keeps both fenced', async () => {
  for (const loseWrite of [true, false]) {
    const authority = broker({
      waitForRetirement: async () => loseWrite,
      channels: new Map([['example', {
        prepare: () => ({
          mode: 'write',
          dispatch: async () => {
            throw new Error('lost')
          },
        }),
      }]]),
    })
    try {
      const browserSessionId = id()
      const handle = (await authority.open(gateway, browserSessionId))!
      const invocation = { gateway, browserSessionId, handle }
      if (loseWrite) expect(await authority.call(invocation, 'example', {})).toEqual({ status: 'unknown' })
      else expect(await authority.close(invocation)).toBe(false)
      expect(await authority.openResult(gateway, id())).toBe(loseWrite ? 'write-unconfirmed' : 'retirement-unconfirmed')
    } finally {
      authority.dispose()
    }
  }
})

it('waits through another retirement starting while the waiting page reauthenticates', async () => {
  const auth = vi.fn(async () => true)
  const firstRelease = pending<boolean>()
  const secondRelease = pending<boolean>()
  const reacquire = pending<boolean>()
  const retire = vi.fn().mockReturnValueOnce(firstRelease.promise).mockReturnValueOnce(secondRelease.promise)
  const authority = broker({ authenticateGateway: auth, waitForRetirement: retire })
  const openPage = async () => {
    const browserSessionId = id()
    const handle = (await authority.open(gateway, browserSessionId))!
    return { gateway, browserSessionId, handle }
  }
  try {
    const first = await openPage()
    const second = await openPage()
    const closeFirst = authority.close(first)
    const opening = authority.openResult(gateway, id())
    await vi.waitFor(() => expect(auth).toHaveBeenCalledTimes(4))
    auth.mockImplementationOnce(async () => await reacquire.promise)
    firstRelease.resolve(true)
    expect(await closeFirst).toBe(true)
    await vi.waitFor(() => expect(auth).toHaveBeenCalledTimes(5))
    const closeSecond = authority.close(second)
    reacquire.resolve(true)
    await vi.waitFor(() => expect(retire).toHaveBeenCalledTimes(2))
    secondRelease.resolve(true)
    expect(await closeSecond).toBe(true)
    expect(await opening).toMatchObject({ ownerGeneration: 'generation' })
  } finally {
    reacquire.resolve(true)
    firstRelease.resolve(true)
    secondRelease.resolve(true)
    authority.dispose()
  }
})
