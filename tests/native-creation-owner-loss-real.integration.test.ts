import { type ChildProcess, fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { OwnerAdapterClient } from '../packages/cli/src/cli/owner-adapter-client.js'
import { createAttachedExecutionControl } from '../packages/cli/src/cli/attached-execution-control.js'
import { ChatExecutionDispatchJournal } from '../packages/cli/src/launcher/chat-execution-dispatch-journal.js'
import { harness } from './fixtures/native-intermediary-harness.js'

const executable = process.env.CORDISX_SESSION_NATIVE_TEST_EXECUTABLE

it.skipIf(!executable)(
  'retains an unassociated creation when its owner dies after a real native response',
  async () => {
    const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-real-creation-'))
    const short = await mkdtemp('/tmp/cx-create-'), home = path.join(short, 'home')
    await symlink(root, home)
    await ensureHomeConfig(path.join(root, 'config.json'))
    await writeFile(
      path.join(root, 'config.toml'),
      [
        'model_provider="fixture"',
        'model="fixture-model"',
        '[model_providers.fixture]',
        'name="fixture"',
        'base_url="http://127.0.0.1:9/v1"',
        'wire_api="responses"',
      ].join('\n'),
      { mode: 0o600 },
    )
    let service: ChildProcess | undefined, owner: OwnerAdapterClient | undefined
    let app: Awaited<ReturnType<typeof harness>> | undefined
    let release!: () => void, reached!: () => void
    const held = new Promise<void>(resolve => {
      release = resolve
    })
    const completion = new Promise<void>(resolve => {
      reached = resolve
    })
    let completionCount = 0
    try {
      service = fork(path.resolve('tests/fixtures/owner-adapter-execution-service.ts'), [home, 'creation-loss'], {
        execArgv: ['--import', 'tsx'],
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      })
      expect((await once(service, 'message'))[0]).toEqual({ ready: true })
      owner = await OwnerAdapterClient.connect({ homeDir: home, appId: 'codex', profileId: 'default', onLost() {} })
      expect(await owner.admit(async command => ({ ok: true, value: command.payload }))).toBe(true)
      const control = createAttachedExecutionControl({ homeDir: root, profileId: 'default', owner: () => owner })
      app = await harness(undefined, undefined, undefined, {
        HOME: root,
        CODEX_HOME: root,
        NO_PROXY: '127.0.0.1,localhost',
        HTTP_PROXY: 'http://127.0.0.1:9',
        HTTPS_PROXY: 'http://127.0.0.1:9',
      }, { executable: executable!, args: ['app-server', '--stdio'] })
      app.server.bindRemoteChatExecution(async value => {
        if (value.type === 'execution-complete') {
          completionCount++
          expect(value.accepted).toBe(true)
          expect((value.result as { thread?: { id?: string } })?.thread?.id).toBeTypeOf('string')
          reached()
          await held
        }
        return await control(value)
      })
      app.send({ id: 'initialize', method: 'initialize', params: { clientInfo: { name: 'synthetic', version: '1' } } })
      await vi.waitFor(async () => expect(JSON.parse(await app!.read()).id).toBe('initialize'), { timeout: 10_000 })
      app.send({ method: 'initialized' })
      const request = app.server.nativeRequest('thread/start', {
        cwd: root,
        model: 'fixture-model',
        modelProvider: 'fixture',
        sandbox: 'read-only',
        approvalPolicy: 'on-request',
      }).catch(() => undefined)
      await Promise.race([
        completion,
        new Promise((_, reject) => setTimeout(() => reject(new Error('no response')), 10_000)),
      ])
      const journal = new ChatExecutionDispatchJournal(
        path.join(root, 'apps/codex/profiles/default/chat-execution.json'),
      )
      expect(await journal.unresolvedCreations()).toMatchObject([{ status: 'pending' }])
      service.kill('SIGKILL')
      await once(service, 'exit')
      await owner.close().catch(() => undefined)
      owner = undefined
      release()
      await request
      await vi.waitFor(async () => expect(await journal.unresolvedCreations()).toMatchObject([{ status: 'unknown' }]))
      expect(completionCount).toBe(1)
    } finally {
      release()
      await app?.close()
      await owner?.close()
      if (service && service.exitCode === null && service.signalCode === null) {
        service.kill('SIGTERM')
        await once(service, 'exit')
      }
      await rm(short, { recursive: true, force: true })
      await rm(root, { recursive: true, force: true })
    }
  },
  30_000,
)
