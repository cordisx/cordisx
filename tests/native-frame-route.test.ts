import { expect, it } from 'vitest'
import {
  assertManagedNativeRoute,
  captureIncomingNativeRoute,
} from '../packages/cli/assets/launcher/native-frame-route.mjs'

it('retains an explicit unbound route rather than recapturing a later owner', () => {
  const route = captureIncomingNativeRoute(JSON.stringify({ method: 'turn/start', params: { threadId: 't' } }), {
    captureThreadRoute: (threadId: string) => ({ threadId, unbound: true }),
  })
  expect(route).toEqual({ threadId: 't', unbound: true })
  expect(() => assertManagedNativeRoute({ method: 'turn/start' }, { providerId: 'configured-worker' }, route))
    .toThrow('Managed conversation service changed')
  expect(() => assertManagedNativeRoute({ method: 'turn/start' }, { providerId: 'openai' }, route)).not.toThrow()
})

it('does not apply existing-thread routing to a new thread', () => {
  const route = captureIncomingNativeRoute(JSON.stringify({ method: 'thread/start', params: {} }), {
    captureThreadRoute: () => {
      throw new Error('unexpected capture')
    },
  })
  expect(route).toBeUndefined()
  expect(() => assertManagedNativeRoute({ method: 'thread/start' }, { providerId: 'configured-worker' }, route))
    .not.toThrow()
})
