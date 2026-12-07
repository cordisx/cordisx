import { expect, it } from 'vitest'
import { ServiceRendererLifecycleProjection } from '../packages/cli/src/cli/service-renderer-lifecycle-projection.js'
import type {
  CordisXPluginActivationItemV1,
  CordisXPluginActivationRecordV1,
} from '../packages/cli/src/plugin-lifecycle-contracts.js'

it('permits only the owner-specified source overlay while retaining the installed lifecycle record', () => {
  const original = {
    id: 'fixture',
    version: '1.0.0',
    digest: `sha256:${'a'.repeat(64)}`,
    moduleGeneration: 'installed',
    enabled: true,
    dependencies: [],
    canonicalSource: 'https://example.invalid/fixture',
  } as CordisXPluginActivationItemV1
  const overlay = {
    ...original,
    digest: `sha256:${'b'.repeat(64)}`,
    moduleGeneration: 'web-dev-1',
    canonicalSource: 'file:///cordisx-local-dev/opaque/fixture.js',
  } as CordisXPluginActivationItemV1
  const active = {
    recordKind: 'active',
    profileId: 'test',
    runtimeGeneration: 'owner',
    revision: 1,
    lastGoodRevision: 1,
    plugins: [original],
  } as CordisXPluginActivationRecordV1
  const snapshot = { active, registryEpoch: 1 }
  const projected = { active: { ...active, plugins: [overlay] }, registryEpoch: 1 }
  const input = {
    owner: snapshot,
    renderer: projected,
    rendererId: 'renderer-1',
    current: () => true,
    resolve: () => {
      throw Error('the installed source must not certify a development graph')
    },
  }
  expect(() => new ServiceRendererLifecycleProjection(input)).toThrow('renderer-identity-lifecycle-unavailable')
  expect(() =>
    new ServiceRendererLifecycleProjection({
      ...input,
      developmentOverride: { owner: original, renderer: overlay },
    })
  ).not.toThrow()
  expect(() =>
    new ServiceRendererLifecycleProjection({
      ...input,
      developmentOverride: { owner: original, renderer: { ...overlay, moduleGeneration: 'wrong' } },
    })
  ).toThrow('renderer-identity-lifecycle-unavailable')
})
