import { expect, it } from 'vitest'
import { pluginPreferenceBindingRef } from '../packages/cli/src/model-catalog/plugin-preference-authority.js'
import { nativeTargetModelCurrent } from '../packages/cli/src/launcher/native-target-model-current.js'

it('reads only the selected plugin model and its own blocked preference', () => {
  let blocked = false
  const reference = pluginPreferenceBindingRef({ pluginId: 'plugin', providerId: 'service' })
  const check = nativeTargetModelCurrent({
    managed: () => undefined,
    pluginPreferencesEnabled: () => true,
    preferences: () => ({
      schemaVersion: 3,
      revision: 1,
      bindings: [{
        bindingRef: reference,
        revision: '1',
        providerFavorite: false,
        entries: [{ id: 'model', blocked }, { id: 'other', blocked: true }],
      }],
    }),
  })
  const session: any = {
    value: { service: { pluginId: 'plugin' }, models: { aliases: [{ gatewayModelId: 'model' }] } },
  }
  expect(check('service', 'model', session)).toBe(true)
  blocked = true
  expect(check('service', 'model', session)).toBe(false)
  blocked = false
  expect(check('service', 'missing', session)).toBe(false)
})

it('honors the target service startup admission and host-owned model authority', () => {
  let admitted = true
  const session: any = {
    value: { service: { pluginId: 'plugin' }, models: { aliases: [{ gatewayModelId: 'model' }] } },
  }
  const check = nativeTargetModelCurrent({
    managed: () => undefined,
    pluginPreferencesEnabled: () => false,
    preferences: () => undefined,
    startup: {
      hasProvider: () => true,
      providerReference: () => ({ pluginId: 'plugin' }),
      nativeCatalogAdmission: () => ({ available: admitted, modelIds: new Set(['model']) }),
    } as any,
  })
  expect(check('service', 'model', session)).toBe(true)
  admitted = false
  expect(check('service', 'model', session)).toBe(false)
  const managed = nativeTargetModelCurrent({
    managed: () => ({ owns: () => true, isCurrentNativeConnection: () => false }) as any,
    pluginPreferencesEnabled: () => false,
    preferences: () => undefined,
  })
  expect(managed('service', 'model', session)).toBe(false)
})
