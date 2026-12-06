import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { createServiceCodexPlatform } from '../packages/cli/src/cli/service-codex-platform.js'
import { serviceRuntimeSources } from '../packages/cli/src/cli/service-runtime-sources.js'
import { ManagementOverlayStore } from '../packages/cli/src/model-catalog/management-overlay.js'
import { localPlatformRuntime } from '../packages/cli/src/providers/local-acp-provider.js'
import { startServiceModelApi } from '../packages/cli/src/launcher/service-model-api.js'
import type { ManagedServiceNativeActivation } from '../packages/cli/src/launcher/managed-service-plugin-lifecycle.js'

it.skipIf(!process.env.CORDISX_REAL_DSH_TEST)(
  'runs DSH tasks through managed and CordisX-admitted native services',
  async () => {
    const root = await mkdtemp(path.join(process.env.CORDISX_EVAL_ROOT ?? '/tmp', 'cx-managed-dsh-'))
    const configPath = path.join(root, 'config.json')
    const config = createDefaultHomeConfig()
    await writeFile(
      configPath,
      JSON.stringify({
        ...config,
        apps: {
          ...config.apps,
          codex: {
            ...config.apps.codex,
            profiles: {
              ...config.apps.codex!.profiles,
              default: {
                ...config.apps.codex!.profiles.default,
                configModelCatalogs: { native: 'native-models.json' },
              },
            },
          },
        },
      }),
    )
    await writeFile(path.join(root, 'native-models.json'), JSON.stringify({ models: [{ slug: 'native-model' }] }))
    const received: { authorized: boolean; model: string; extra: string | undefined }[] = []
    const gateway = createServer((request, response) => {
      void (async () => {
        let body = ''
        for await (const chunk of request) body += String(chunk)
        const parsed = JSON.parse(body) as { model?: string }
        received.push({
          authorized: request.headers.authorization === 'Bearer synthetic-key',
          model: parsed.model ?? '',
          extra: request.headers.extra as string | undefined,
        })
        const text = 'SYNTHETIC_MANAGED_DSH_OK'
        const item = {
          id: 'message-fixture',
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text, annotations: [] }],
        }
        const events = [
          { type: 'response.created', response: { id: 'response-fixture', status: 'in_progress', output: [] } },
          {
            type: 'response.output_item.added',
            output_index: 0,
            item: { ...item, status: 'in_progress', content: [] },
          },
          { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: text },
          { type: 'response.output_item.done', output_index: 0, item },
          {
            type: 'response.completed',
            response: {
              id: 'response-fixture',
              object: 'response',
              status: 'completed',
              output: [item],
              usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
            },
          },
        ]
        response.writeHead(200, { 'content-type': 'text/event-stream' })
          .end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
      })().catch(() => response.writeHead(500).end())
    })
    await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve))
    const address = gateway.address()
    if (!address || typeof address === 'string') throw Error('LOCAL_GATEWAY_UNAVAILABLE')
    await writeFile(
      path.join(root, 'config.toml'),
      [
        '[model_providers.native]',
        'name = "Native fixture"',
        'wire_api = "responses"',
        `base_url = "http://127.0.0.1:${address.port}/v1"`,
        'experimental_bearer_token = "synthetic-key"',
        '[model_providers.native.http_headers]',
        'extra = "synthetic-header"',
      ].join('\n'),
    )
    const activation = {
      nativeProviderIds: ['fixture'],
      prepareNativeConnection() {
        return {
          value: {
            service: { pluginId: 'fixture-plugin', serviceId: 'gateway', generation: 'one' },
            endpoint: {
              origin: `http://127.0.0.1:${address.port}`,
              apiPath: '/v1',
              auth: { scheme: 'bearer', token: 'synthetic-key' },
            },
            models: {
              generation: 'one',
              defaultAlias: 'synthetic-model',
              aliases: [{ alias: 'synthetic-model', gatewayModelId: 'synthetic-model' }],
            },
            cleanup: { authorityId: 'fixture' },
          },
          dispose() {},
        }
      },
    } as unknown as ManagedServiceNativeActivation
    const api = await startServiceModelApi({
      homeDir: root,
      configPath,
      profileId: 'fixture',
      environment: { CORDISX_MODEL_API_PORT: '0' },
      activation,
    })
    const platform = createServiceCodexPlatform({
      backend: { models: async () => ({ providers: [] }), nativeRequest: vi.fn() as never },
      stateDirectory: root,
      generation: 'fixture',
      localRuntime: localPlatformRuntime('fixture', configPath, root),
      localRuntimeConfigPath: configPath,
      localRuntimeEnvironment: { ...process.env, DSH_HOME: path.join(root, 'dsh'), NO_PROXY: '127.0.0.1,localhost' },
      managedRuntime: serviceRuntimeSources({
        managed: {
          ...api.managedRuntime,
          connect: async (providerId, modelId, signal) => {
            const connection = await api.managedRuntime.connect(providerId, modelId, signal)
            return { ...connection, headers: { ...connection.headers, extra: 'synthetic-header' } }
          },
        },
        configPath,
        codexHome: root,
        profileId: 'default',
        environment: {},
        preferences: new ManagementOverlayStore(async () => {}),
      }),
    })
    try {
      const catalog = await platform.listRuntimeTargets!()
      if (!catalog.ok) throw Error('runtime catalog unavailable')
      const target = catalog.value.targets.find(item => item.runtimeId === 'dsh' && item.serviceId === 'fixture')
      if (!target) throw Error('managed DSH target unavailable')
      const created = await platform.createTask({ model: target.model.ref, cwd: root })
      if (!created.ok) throw Error(`DSH creation failed: ${created.error.code}`)
      expect(api.reserveForLifecycle(['fixture-plugin'])).toBeUndefined()
      const sent = await platform.submitTurn({
        session: created.value.ref,
        message: 'Reply with the synthetic marker.',
      })
      if (!sent.ok) throw Error(`DSH submission failed: ${sent.error.code}`)
      await vi.waitFor(async () => {
        const read = await platform.readTask({ session: created.value.ref })
        expect(read.ok && read.value.turns.at(-1)?.state).toBe('completed')
        expect(read.ok && read.value.turns.at(-1)?.items).toEqual(expect.arrayContaining([
          expect.objectContaining({ kind: 'assistant-message', text: 'SYNTHETIC_MANAGED_DSH_OK' }),
        ]))
      }, { timeout: 45_000, interval: 250 })
      expect(received).toContainEqual({ authorized: true, model: 'synthetic-model', extra: 'synthetic-header' })
      const nativeTarget = catalog.value.targets.find(item => item.runtimeId === 'dsh' && item.serviceId === 'native')
      if (!nativeTarget) throw Error('native DSH target unavailable')
      const nativeCreated = await platform.createTask({ model: nativeTarget.model.ref, cwd: root })
      if (!nativeCreated.ok) throw Error(`Native DSH creation failed: ${nativeCreated.error.code}`)
      const nativeSent = await platform.submitTurn({
        session: nativeCreated.value.ref,
        message: 'Reply with the synthetic marker.',
      })
      if (!nativeSent.ok) throw Error(`Native DSH submission failed: ${nativeSent.error.code}`)
      await vi.waitFor(async () => {
        const read = await platform.readTask({ session: nativeCreated.value.ref })
        expect(read.ok && read.value.turns.at(-1)?.state).toBe('completed')
        expect(read.ok && read.value.turns.at(-1)?.items).toEqual(expect.arrayContaining([
          expect.objectContaining({ kind: 'assistant-message', text: 'SYNTHETIC_MANAGED_DSH_OK' }),
        ]))
      }, { timeout: 45_000, interval: 250 })
      expect(received).toContainEqual({ authorized: true, model: 'native-model', extra: 'synthetic-header' })
    } finally {
      await platform.close()
      expect(api.reserveForLifecycle(['fixture-plugin'])?.release()).toBe(true)
      await api.close()
      gateway.closeAllConnections()
      await new Promise<void>(resolve => gateway.close(() => resolve()))
      await rm(root, { recursive: true, force: true })
    }
  },
  60_000,
)
