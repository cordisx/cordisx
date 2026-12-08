import { expect, it } from 'vitest'
import { bindDelegatedProviderStamp } from '../packages/cli/src/launcher/native-delegated-binding.js'

it('binds a direct start to the current remote owner, target, model and credential lease', async () => {
  let check:
    | ((
      value: { threadId: string; providerId: string; model?: string; turn: string; source?: string },
    ) => Promise<string | undefined>)
    | undefined
  let ownerCurrent = true, validLease = true, source = 'remote', model = 'model'
  let targetCheck: ((value: { threadId: string; turn: string }) => Promise<boolean>) | undefined
  const seenTargets: unknown[] = []
  bindDelegatedProviderStamp({
    attachedCodexMessages: async (scope: unknown) => {
      seenTargets.push(scope)
      return ownerCurrent
    },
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
      bindDirectTargetScope: (value: typeof targetCheck) => {
        targetCheck = value
      },
    },
  } as never)
  const request = { threadId: 'target', providerId: 'aiden', model: 'model', turn: 'direct-start:one' }
  expect(await targetCheck!({ threadId: 'target', turn: request.turn })).toBe(true)
  expect(seenTargets.at(-1)).toEqual({ source: 'target', target: 'target', turn: request.turn, kind: 'desktop-direct' })
  expect(await check!(request)).toMatch(/^[a-f0-9]{64}$/u)
  ownerCurrent = false
  expect(await targetCheck!({ threadId: 'target', turn: request.turn })).toBe(false)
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
  source = 'remote'
  expect(await check!({ ...request, source: 'caller-chat', turn: 'caller-turn' })).toMatch(/^[a-f0-9]{64}$/u)
  expect(seenTargets.at(-1)).toEqual({ source: 'caller-chat', target: 'target', turn: 'caller-turn' })
})
