import type { spawn as nodeSpawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import { nativeModelProviderCatalog } from '../packages/cli/src/launcher/native-model-provider-catalog.js'
import { nativeManagedModelList } from '../packages/cli/src/launcher/native-managed-model-list.js'
import { imageAdmission } from '../packages/cli/src/launcher/session-image-admission.js'
import type { ManagedServiceNodeActivation } from '../packages/cli/src/launcher/managed-service-node-host.js'
import type { NativeSubmissionControlServer } from '../packages/cli/src/launcher/native-submission-control-server.js'
import { declaration, definition, fixture, owner, runtime, syntheticChild } from './managed-service-runtime-fixture.js'

it('keeps exact published image capability through connection, catalog, native list and admission', async () => {
  const { root, home } = await fixture()
  const host = runtime(home, {
    spawn: (() => syntheticChild({ exitOnKill: 'SIGTERM' }).child) as typeof nodeSpawn,
    fetch: async () => new Response(null, { status: 204 }),
  })
  const binding = host.bind({
    owner: owner('image-fixture', 'plugin-one'),
    source: 'https://plugins.example.test/image',
    declaration: declaration('gateway', 'image-fixture', []),
    artifactDirectory: root,
  }, new AbortController().signal)
  try {
    const registration = await binding.registry.register(definition('gateway'), {
      revision: `sha256:${'1'.repeat(64)}`,
    })
    expect(registration.nativeProviderCapabilities?.supportsImageInput).toBe(true)
    expect((await registration.ensureReady()).status).toBe('ready')
    const reasoningCapabilities = { efforts: ['medium'] as const, defaultEffort: 'medium' as const }
    const image = {
      type: 'image',
      url:
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR4nGP4qJZAU8QwasGoBaMWjFowasGoBaMWjFowasGoBaMWDBULACU23EzyKFLPAAAAAElFTkSuQmCC',
    }
    for (const value of [true, false, undefined]) {
      const generation = `catalog-${String(value)}`
      const tuple = ['one', 'model-one', reasoningCapabilities, ...(value === undefined ? [] : [null, value])]
      const digest = `sha256:${
        createHash('sha256').update(JSON.stringify([generation, 'one', [tuple]])).digest('hex')
      }` as const
      const result = await registration.publishNativeProvider({
        providerId: 'image-provider',
        compositionOrigin: 'api',
        catalog: {
          generation,
          digest,
          defaultAlias: 'one',
          routes: [{
            alias: 'one',
            gatewayModelId: 'model-one',
            reasoningCapabilities,
            ...(value === undefined ? {} : { supportsImageInput: value }),
          }],
        },
      })
      expect(result.status).toBe('accepted')
      if (result.status !== 'accepted') throw new Error('fixture-publication-failed')
      const activation = {
        nativeProviderIds: host.listNativeProviderIds(),
        prepareNativeConnection: (id: string) => host.preparePublishedNativeConnection(id),
      } as unknown as ManagedServiceNodeActivation
      const catalog = nativeModelProviderCatalog(activation)
      const model = (await catalog())[0]!.models[0]!
      expect(model.supportsImageInput).toBe(value)
      const list = nativeManagedModelList({ owns: id => id === 'image-provider', catalog })
      const native = {
        nativeRequest: async (method: string) =>
          method === 'thread/read'
            ? { thread: { id: 'session', modelProvider: 'image-provider' } }
            : await list({ providerId: 'image-provider' }),
      } as unknown as Pick<NativeSubmissionControlServer, 'nativeRequest'>
      expect(await imageAdmission(native, catalog, 'session', { model: 'model-one', input: [image] }, 'start'))
        .toBe(
          value === true
            ? undefined
            : value === false
            ? 'session-image-unsupported'
            : 'session-image-capability-unconfirmed',
        )
      await result.publication.dispose()
    }
  } finally {
    await binding.dispose()
  }
})
