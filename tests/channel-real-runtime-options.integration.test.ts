import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { AcpTransport } from '../packages/cli/src/launcher/acp-transport.js'
import { ChannelAcpWorker } from '../packages/cli/src/launcher/channel-acp-worker.js'

it.skipIf(!process.env.CORDISX_REAL_AGY_TEST).each(['agy', 'claude-code', 'dsh'] as const)(
  'reads the actual %s session options before using a runtime capability',
  async runtime => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cx-real-options-'))
    const bin = path.join(root, 'bin')
    const requests = vi.spyOn(AcpTransport.prototype, 'request')
    let worker: Awaited<ReturnType<typeof ChannelAcpWorker.start>> | undefined
    try {
      await mkdir(bin)
      if (runtime === 'agy' && process.env.CORDISX_TEST_AGY_EXECUTABLE) {
        await symlink(process.env.CORDISX_TEST_AGY_EXECUTABLE, path.join(bin, 'agy'))
      }
      const models = runtime === 'agy'
        ? { agy: ['fixture-model'] }
        : runtime === 'claude-code'
        ? { claude: ['fixture-model'] }
        : { codex: ['fixture-model'] }
      const protocol = runtime === 'agy'
        ? 'google-generative-ai' as const
        : runtime === 'claude-code'
        ? 'anthropic-messages' as const
        : 'openai-responses' as const
      const config = {
        ...createDefaultHomeConfig(),
        providers: [{
          id: 'fixture',
          kind: 'model-service' as const,
          displayName: 'Fixture',
          baseUrl: `http://127.0.0.1:9999/${runtime === 'agy' ? 'v1beta' : 'v1'}`,
          apiKeyEnv: 'KEY',
          protocols: [protocol],
          models,
        }],
        environmentVariables: [{ name: 'KEY', value: 'synthetic-key', enabled: true }],
      }
      worker = await ChannelAcpWorker.start({
        runtime,
        config,
        providerId: 'fixture',
        model: 'fixture-model',
        cwd: root,
        ...(runtime === 'claude-code' ? { effort: 'high' as const } : {}),
        env: { HOME: root, PATH: `${bin}:${process.env.PATH}`, NO_PROXY: '127.0.0.1,localhost' },
        handlers: { update: () => {} },
        ...(runtime === 'agy' ? { agyAppDataDir: `cordisx-test-options-${process.pid}` } : {}),
      })
      expect(await worker.create(root)).toBeTruthy()
      const created = requests.mock.results[requests.mock.calls.findIndex(call => call[0] === 'session/new')]
      const response = await created?.value as { configOptions?: Array<{ id?: string; type?: string }> }
      expect(response.configOptions).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'model' })]))
      if (runtime === 'claude-code') {
        const index = requests.mock.calls.findIndex(call =>
          call[0] === 'session/set_config_option' && (call[1] as { configId?: string }).configId === 'effort'
        )
        expect(requests.mock.calls[index]?.[1]).toMatchObject({ configId: 'effort', value: 'high' })
        const changed = await requests.mock.results[index]?.value as { configOptions?: unknown[] }
        expect(changed.configOptions).toEqual(expect.arrayContaining([
          expect.objectContaining({ id: 'effort', currentValue: 'high' }),
        ]))
      }
    } finally {
      requests.mockRestore()
      await worker?.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  45_000,
)
