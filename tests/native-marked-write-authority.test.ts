import { expect, it } from 'vitest'
import {
  nativeMarkedWriteAuthority,
  validPreparedService,
} from '../packages/cli/src/launcher/native-marked-write-authority.js'
import { requestKey } from '../packages/cli/src/launcher/native-submission-records.js'

it('revalidates a consumed remote operation without reauthorizing or blocking an unchanged refresh', async () => {
  let revision = 1, valid = true, providerId = 'service'
  const operation: any = {
    token: 'token',
    state: 'consumed',
    request: { key: requestKey('request') },
    scope: {},
    pending: { providerId: 'service', model: 'model' },
    serviceSource: 'remote',
    credential: { serviceGeneration: 'remote-generation', dispose() {} },
  }
  const operations = new Map([['token', operation]])
  const authority = nativeMarkedWriteAuthority({
    options: {
      providerSource: () => 'remote',
      selection: { snapshot: () => ({ revision, effective: { providerId, model: 'model' } }) },
    } as any,
    operations,
    disposed: () => false,
    now: Date.now,
    release: async () => {},
    validSelection: async () => true,
    validateLease: async () => valid,
    revalidateSelection: () => true,
    revalidateRuntime: async () => true,
  })
  const request = { operationToken: 'token', requestId: 'request' }
  revision++
  expect(await authority.validateForWrite(request)).toBe(true)
  expect(operation.state).toBe('consumed')
  valid = false
  expect(await authority.validateForWrite(request)).toBe(false)
  valid = true
  providerId = 'other-service'
  expect(await authority.validateForWrite(request)).toBe(false)
  operations.delete('token')
  expect(await authority.validateForWrite(request)).toBe(false)
})

it('checks the selected managed model as well as the retained service generation', async () => {
  let modelAvailable = true, identity = 'same-service-generation', switchDuringRead = false, reads = 0
  const input: any = {
    options: {
      providerSource: () => 'managed',
      readManagedIdentity: async () => {
        if (!modelAvailable) return undefined
        if (switchDuringRead && ++reads === 2) identity = 'different-service-generation'
        return identity
      },
    },
    selection: { providerId: 'service', model: 'model' },
    source: 'managed',
    credential: { serviceGeneration: 'generation', dispose() {} },
    validateLease: async () => true,
  }
  expect(await validPreparedService(input)).toBe(true)
  modelAvailable = false
  expect(await validPreparedService(input)).toBe(false)
  modelAvailable = true
  switchDuringRead = true
  expect(await validPreparedService(input)).toBe(false)
})
