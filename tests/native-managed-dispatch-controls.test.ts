import { expect, it } from 'vitest'
import { prepareManagedNativeDispatch } from '../packages/cli/assets/launcher/native-managed-dispatch.mjs'

it('pins the Host-authorized model while preserving native effort and service tier', () => {
  const params = {
    threadId: 'thread',
    model: 'changed-model',
    effort: 'low',
    serviceTier: 'priority',
    input: [{ type: 'text', text: 'synthetic', text_elements: [] }],
  }
  prepareManagedNativeDispatch(
    { method: 'turn/start' },
    params,
    {},
    { providerId: 'managed', model: 'authorized-model', configOverrides: {} },
    'cordisx.operation_token',
    {
      object: (value: unknown) => value && typeof value === 'object' ? value : undefined,
      configuredOverrides: () => ({}),
    },
  )
  expect(params).toMatchObject({ model: 'authorized-model', effort: 'low', serviceTier: 'priority' })
})
