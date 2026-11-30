import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ChannelNativeSessions } from '../packages/cli/src/launcher/channel-native-sessions.js'
import { fixture, message, settle } from './helpers/channel-conversation-fixture.js'

// Opt in with the path to an already-running, authorized local model API binding.
// No binding, key, provider name or real business message is committed by this test.
it.skipIf(!process.env.CORDISX_REAL_MODEL_API_BINDING)(
  'dispatches a simulated Channel message through real DSH and a real model',
  async () => {
    const binding = JSON.parse(await readFile(process.env.CORDISX_REAL_MODEL_API_BINDING!, 'utf8')) as {
      baseUrl: string
      accessKeyFile: string
    }
    const key = (await readFile(binding.accessKeyFile, 'utf8')).trim()
    const headers = { authorization: `Bearer ${key}` }
    const listing = await fetch(`${binding.baseUrl}/models`, {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    })
    if (!listing.ok) throw new Error('LOCAL_MODEL_CATALOG_UNAVAILABLE')
    const catalog = await listing.json() as { data?: { id: string; invocation: string }[] }
    const model = catalog.data?.find(item => item.invocation === 'model' && typeof item.id === 'string')?.id
    if (!model) throw new Error('REAL_MODEL_UNAVAILABLE')
    const root = await mkdtemp(path.join(os.tmpdir(), 'cx-real-channel-'))
    const f = await fixture(undefined, false)
    const native = new ChannelNativeSessions({
      bridge: () => undefined,
      nativeRequest: vi.fn() as never,
      cwd: root,
      execution: { defaults: async () => ({ settings: {} }) } as never,
      configuration: { validateProject: async () => {}, prepareProject: async () => ({ cwd: root }) } as never,
      models: async () => ({
        status: 'ok',
        providers: [{ providerId: 'local-test-gateway', models: [{ id: model }] }],
      }),
      external: {
        config: async () => createDefaultHomeConfig(),
        env: { HOME: root, DSH_HOME: path.join(root, '.dsh'), PATH: process.env.PATH, NO_PROXY: '127.0.0.1,localhost' },
        managed: id => id === 'local-test-gateway',
        connect: async () => ({ baseUrl: binding.baseUrl, headers, protocols: ['openai-responses'], dispose() {} }),
      },
    })
    ;(f.consumer as unknown as { input: { native: () => unknown } }).input.native = () => native
    f.consumer.setNativeExtras(() => native)
    try {
      await f.consumer.policySet({ enabled: true, autoCreate: true, autoReply: true }, 0)
      const configured = await f.consumer.taskSettings.call('task-config-set', {
        config: {
          externalRuntimePermissions: 'runtime-managed',
          defaults: { runtime: 'dsh', providerId: 'local-test-gateway', model, projectId: 'synthetic-project' },
        },
        expectedRevision: 0,
      })
      expect(configured).toMatchObject({ status: 'ok' })
      await f.consumer.receive(
        'synthetic-real-model',
        message('synthetic-real-model', 'Reply with OK. Do not call tools.'),
      )
      await vi.waitFor(async () => {
        await settle(f.consumer)
        expect(f.consumer.status().jobs).toEqual(
          expect.arrayContaining([expect.objectContaining({ state: 'completed' })]),
        )
      }, { timeout: 90_000, interval: 500 })
      expect(f.consumer.bindings()[0]?.sessionId).toMatch(/^cx-acp-/u)
      expect(f.runtime.notifyOnce).toHaveBeenCalled()
      expect((await readFile(f.file, 'utf8')).includes(key)).toBe(false)
    } finally {
      await native.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  120_000,
)
