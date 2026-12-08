import { expect, it } from 'vitest'
import type { ManagerSnapshot } from '../packages/cli/src/renderer/manager.js'
import { managerAddress, readManagerAddress } from '../packages/cli/src/renderer/manager/model/browser-route.js'

function owner(source: string, authorized = true) {
  return {
    settingsNavigationItems: [{ id: 'chat:nav', owner: 'chat', disabled: false }],
    plugins: [{ id: 'chat', source }],
    navigation: {
      routes: [{
        owner: 'chat',
        id: 'session',
        valid: true,
        authorized,
        definition: { outlet: 'manager.content', path: '/manager/extensions/chat/:provider/:id' },
      }],
    },
  } as unknown as ManagerSnapshot
}

it('binds declared parameters and scalar types to the current contribution, source and route', () => {
  const route = {
    kind: 'manager-content',
    id: 'chat:nav',
    reference: { id: 'session', params: { provider: '供应商/one', id: 12 } },
  } as const
  const address = managerAddress(route, owner('private-source'))!
  expect(address).toMatch(/^\/manager\/app\//u)
  expect(address).not.toContain('#')
  expect(address).not.toContain('private-source')
  const restored = readManagerAddress(address)!
  expect(restored).toMatchObject(route)
  expect(managerAddress(restored, owner('private-source'))).toBe(address)
  expect(managerAddress(restored, owner('another source'))).toBeUndefined()
  expect(managerAddress(restored, owner('private-source', false))).toBeUndefined()
  expect(
    managerAddress({
      ...route,
      reference: { ...route.reference, params: { ...route.reference.params, extra: 'draft' } },
    }, owner('private-source')),
  ).toBeUndefined()
  expect(readManagerAddress(address + '&p.id=12')).toEqual({ kind: 'unavailable' })
})
it('keeps invalid locators explicit and leaves a bare root to normal startup', () => {
  expect(readManagerAddress('')).toBeUndefined()
  for (const hash of ['/manager/missing', '/manager/%', '/manager/app/other/chat?source=short']) {
    expect(readManagerAddress(hash)).toEqual({ kind: 'unavailable' })
  }
  for (const kind of ['chat-execution', 'notification-rules'] as const) {
    expect(readManagerAddress(managerAddress({ kind }, owner('a'))!)).toEqual({ kind })
  }
})
