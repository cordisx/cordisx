import { expect, it } from 'vitest'
import { buildDeferredPermissionPlan } from '../packages/cli/src/permission-deferral.js'
import { ownerLifecycleReviewOptions } from '../packages/cli/src/renderer/manager/permission-review.js'

it('offers only supported persistent installation choices for Web and native clients', () => {
  const plan = buildDeferredPermissionPlan({
    planId: 'fixture-review',
    operation: 'install',
    profileId: 'default',
    identity: { pluginId: 'fixture', source: 'https://example.test/fixture' },
    binding: { operationId: 'fixture-review', runtimeGeneration: 'owner' },
    declarations: [{ name: 'models.read', required: true, scope: { providers: ['codex'] } }],
    policiesV2: [],
    policiesV4: [],
  })
  const options = { sessionOnly: true, requireTrustedEvents: true }
  expect(ownerLifecycleReviewOptions(plan, options, true)).toEqual({
    sessionOnly: false,
    requireTrustedEvents: true,
    allowPersistentOnly: true,
  })
  expect(ownerLifecycleReviewOptions(plan, options)).toEqual(options)
  expect(ownerLifecycleReviewOptions(plan, undefined)).toBeUndefined()
  const task = { ...plan, declarations: [{ ...plan.declarations[0]!, capability: 'tasks.catalog.read' as const }] }
  expect(ownerLifecycleReviewOptions(task, options, true)).toEqual({
    sessionOnly: false,
    requireTrustedEvents: true,
    allowPersistentOnly: true,
  })
  expect(ownerLifecycleReviewOptions(task, options, true, 'native')).toEqual({
    sessionOnly: false,
    requireTrustedEvents: true,
    allowPersistentOnly: true,
  })
  const other = { ...plan, declarations: [{ ...plan.declarations[0]!, capability: 'ui.host-dom.read' as const }] }
  expect(ownerLifecycleReviewOptions(other, options, true)).toEqual(options)
  const multiple = { ...plan, declarations: [...plan.declarations, other.declarations[0]!] }
  expect(ownerLifecycleReviewOptions(multiple, options, true)).toEqual(options)
  expect(ownerLifecycleReviewOptions(multiple, options, true, 'native')).toEqual({
    sessionOnly: false,
    requireTrustedEvents: true,
    allowPersistentOnly: true,
  })
  const channel = {
    ...plan,
    declarations: [{ ...plan.declarations[0]!, capability: 'channel.events.receive' as const }],
  }
  expect(ownerLifecycleReviewOptions(channel, options, true)).toEqual(options)
  expect(ownerLifecycleReviewOptions(channel, options, true, 'service-channel')).toEqual({
    sessionOnly: false,
    requireTrustedEvents: true,
    allowPersistentOnly: true,
  })
  const runtime = { ...plan, declarations: [...plan.declarations, task.declarations[0]!] }
  expect(ownerLifecycleReviewOptions(runtime, options, true)).toEqual({
    sessionOnly: false,
    requireTrustedEvents: true,
    allowPersistentOnly: true,
  })
  expect(ownerLifecycleReviewOptions(runtime, options, true, 'native')).toEqual({
    sessionOnly: false,
    requireTrustedEvents: true,
    allowPersistentOnly: true,
  })
  const create = { ...plan, declarations: [{ ...plan.declarations[0]!, capability: 'tasks.create' as const }] }
  expect(ownerLifecycleReviewOptions(create, options, true)).toEqual({
    sessionOnly: false,
    requireTrustedEvents: true,
    allowPersistentOnly: true,
  })
})
