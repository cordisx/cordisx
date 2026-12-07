import { expect, it, vi } from 'vitest'
import { DesktopLogicalTurnAuthority } from '../packages/cli/src/launcher/desktop-logical-turn-authority.js'

const scope = {
  targetId: 'window',
  rendererGeneration: 'generation',
  navigationGeneration: 1,
  composerId: 'composer',
  threadId: 'thread',
}

it('rechecks image admission for the exact logical target before dispatch', async () => {
  let allowed = true
  const imageAllowed = vi.fn(async () => allowed)
  const authority = new DesktopLogicalTurnAuthority(async () => 'desktop:one', undefined, undefined, imageAllowed)
  const token = (await authority.issue(scope))!
  expect(await authority.begin(token, 'thread', 'request')).toBe(true)
  expect(await authority.authorize(token, 'request', true)).toBe(true)
  allowed = false
  expect(await authority.authorize(token, 'request', true)).toBe('image-unavailable')
  expect(imageAllowed).toHaveBeenCalledWith(scope, 'thread')
})

it('ties an observed turn to the exact acknowledged Host submission and current account', async () => {
  const identity = vi.fn(async () => 'desktop:one')
  const authority = new DesktopLogicalTurnAuthority(identity)
  const token = (await authority.issue(scope))!
  expect(await authority.begin(token, 'thread', 'request')).toBe(true)
  expect(await authority.authorize(token, 'other')).toBe(false)
  expect(await authority.authorize(token, 'request')).toBe(true)
  authority.observe('turn/started', { threadId: 'thread', turn: { id: 'turn' } })
  const pending = authority.activeIdentity('thread', 'turn')
  expect(authority.confirm(token, 'thread', 'turn', 'request')).toBe(true)
  expect(await pending).toBe('desktop:one')
  identity.mockResolvedValue('desktop:other')
  expect(await authority.activeIdentity('thread', 'turn')).toBeUndefined()
  authority.observe('turn/completed', { threadId: 'thread', turn: { id: 'turn' } })
  identity.mockResolvedValue('desktop:one')
  expect(await authority.activeIdentity('thread', 'turn')).toBeUndefined()
})

it('rejects competing starts, mismatched turns and cross-thread ticket use', async () => {
  const authority = new DesktopLogicalTurnAuthority(async () => 'desktop:one')
  const first = (await authority.issue(scope))!, second = (await authority.issue(scope))!
  expect(await authority.begin(first, 'other', 'request')).toBe(false)
  expect(await authority.begin(first, 'thread', 'request')).toBe(true)
  expect(await authority.begin(second, 'thread', 'other-request')).toBe(false)
  authority.observe('turn/started', { threadId: 'thread', turn: { id: 'other-turn' } })
  expect(authority.confirm(first, 'thread', 'turn', 'request')).toBe(false)
  expect(await authority.activeIdentity('thread', 'other-turn')).toBeUndefined()
})

it('withholds identity if the turn finishes while the account read is in flight', async () => {
  let finish!: (value: string) => void
  const identity = vi.fn(async () => 'desktop:one')
  const authority = new DesktopLogicalTurnAuthority(identity)
  const token = (await authority.issue(scope))!
  expect(await authority.begin(token, 'thread', 'request')).toBe(true)
  expect(authority.confirm(token, 'thread', 'turn', 'request')).toBe(true)
  authority.observe('turn/started', { threadId: 'thread', turn: { id: 'turn' } })
  identity.mockImplementationOnce(() =>
    new Promise(resolve => {
      finish = resolve
    })
  )
  const result = authority.activeIdentity('thread', 'turn')
  authority.observe('turn/completed', { threadId: 'thread', turn: { id: 'turn' } })
  finish('desktop:one')
  expect(await result).toBeUndefined()
})

it('rechecks the native owner without reentering the blocked Desktop input queue', async () => {
  const identity = vi.fn(async () => 'desktop:one')
  const ownerIdentity = vi.fn(async () => 'desktop:one')
  const dispatchIdentity = vi.fn(async () => 'desktop:one')
  const authority = new DesktopLogicalTurnAuthority(identity, ownerIdentity, dispatchIdentity)
  const token = (await authority.issue(scope, 'destination', 'attached-operation-token'))!
  identity.mockRejectedValue(new Error('Desktop input queue is waiting for admission'))
  expect(await authority.begin(token, 'destination', 'request')).toBe(true)
  dispatchIdentity.mockResolvedValueOnce('desktop:other')
  expect(await authority.authorize(token, 'request')).toBe(false)
  expect(await authority.authorize(token, 'request')).toBe(true)
  expect(identity).toHaveBeenCalledOnce()
  authority.observe('turn/started', { threadId: 'destination', turn: { id: 'turn' } })
  expect(authority.confirm(token, 'destination', 'turn', 'request')).toBe(true)
  expect(await authority.activeIdentity('destination', 'turn')).toBe('desktop:one')
  expect(ownerIdentity).toHaveBeenCalledOnce()
})

it('refuses an attached turn when the independently read owner differs', async () => {
  const authority = new DesktopLogicalTurnAuthority(
    async () => 'desktop:one',
    async () => 'desktop:one',
    async () => 'desktop:other',
  )
  const token = (await authority.issue(scope, 'destination', 'attached-operation-token'))!
  expect(await authority.begin(token, 'destination', 'request')).toBe(false)
})
