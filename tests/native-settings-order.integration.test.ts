import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { harness } from './fixtures/native-intermediary-harness.js'

it.skipIf(!process.env.CORDISX_SESSION_NATIVE_TEST_EXECUTABLE).each([false, true])(
  'observes native settings updates with experimental capability %s',
  async experimentalApi => {
    const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-settings-order-'))
    let app: Awaited<ReturnType<typeof harness>> | undefined
    try {
      await writeFile(
        path.join(root, 'config.toml'),
        [
          'model_provider="fixture"',
          'model="fixture-model"',
          '[model_providers.fixture]',
          'name="fixture"',
          'base_url="http://127.0.0.1:9/v1"',
          'env_key="FIXTURE_KEY"',
          'wire_api="responses"',
        ].join('\n'),
        { mode: 0o600 },
      )
      app = await harness(undefined, undefined, undefined, {
        HOME: root,
        CODEX_HOME: root,
        FIXTURE_KEY: 'synthetic',
        NO_PROXY: '127.0.0.1,localhost',
      }, { executable: process.env.CORDISX_SESSION_NATIVE_TEST_EXECUTABLE!, args: ['app-server', '--stdio'] })
      app.send({
        id: 'initialize',
        method: 'initialize',
        params: { clientInfo: { name: 'synthetic', version: '1' }, capabilities: { experimentalApi } },
      })
      expect(JSON.parse(await app.read(10_000)).id).toBe('initialize')
      app.send({ method: 'initialized' })
      const created = await app.server.nativeRequest('thread/start', {
        cwd: root,
        model: 'fixture-model',
        modelProvider: 'fixture',
        sandbox: 'danger-full-access',
        approvalPolicy: 'never',
      }) as any
      const threadId = created.thread.id as string
      app.send({
        id: 'native-policy',
        method: 'thread/settings/update',
        params: {
          threadId,
          sandboxPolicy: { type: 'readOnly', networkAccess: false },
          approvalPolicy: 'never',
        },
      })
      let response: any, notification: any
      const frames: unknown[] = []
      for (let index = 0; index < 100 && (!response || experimentalApi && !notification); index++) {
        const frame = JSON.parse(
          await app.read(10_000).catch(() => {
            throw new Error(JSON.stringify(frames))
          }),
        )
        frames.push({ id: frame.id, method: frame.method, error: frame.error })
        if (frame.id === 'native-policy') response = frame
        if (frame.method === 'thread/settings/updated' && frame.params?.threadId === threadId) notification = frame
      }
      if (!experimentalApi) {
        expect(response.error).toMatchObject({ code: -32600, message: expect.stringContaining('experimentalApi') })
        return
      }
      expect(response?.error).toBeUndefined()
      expect(notification.params.threadSettings.sandboxPolicy).toMatchObject({ type: 'readOnly' })
      expect(notification.params).not.toHaveProperty('requestId')
      expect(notification.params).not.toHaveProperty('revision')
    } finally {
      await app?.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  60_000,
)
