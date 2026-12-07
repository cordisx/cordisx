import { expect, it } from 'vitest'
import { bindDelegatedProviderStamp } from '../packages/cli/src/launcher/native-delegated-binding.js'

it('binds a direct start to the current remote owner, target, model and credential lease', async () => {
  let check:
    | ((value: { threadId: string; providerId: string; model?: string; turn: string }) => Promise<string | undefined>)
    | undefined
  let ownerCurrent = true, validLease = true, source = 'remote', model = 'model'
  bindDelegatedProviderStamp({
    attachedCodexMessages: async () => ownerCurrent,
    source: () => source,
    cdp: { queueReplayAllowed: () => false },
    remote: {
      queueOwner: () => ({ id: 'owner', generation: 'generation' }),
      matchesOwner: () => true,
    },
    controller: {
      boundRemoteIdentity: () => ({ model, generation: 'binding' }),
      borrowRemoteQueueLease: () => ({ serviceFingerprint: 'credential', validate: async () => validLease }),
    },
    control: {
      bindDelegatedScope: () => {},
      bindDirectStartScope: (value: typeof check) => {
        check = value
      },
    },
  } as never)
  const request = { threadId: 'target', providerId: 'aiden', model: 'model', turn: 'direct-start:one' }
  expect(await check!(request)).toMatch(/^[a-f0-9]{64}$/u)
  ownerCurrent = false
  expect(await check!(request)).toBeUndefined()
  ownerCurrent = true
  validLease = false
  expect(await check!(request)).toBeUndefined()
  validLease = true
  model = 'changed'
  expect(await check!(request)).toBeUndefined()
  model = 'model'
  source = 'config'
  expect(await check!(request)).toBeUndefined()
})
