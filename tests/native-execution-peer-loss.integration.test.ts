import { type ChildProcess, fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { OwnerAdapterClient } from '../packages/cli/src/cli/owner-adapter-client.js'
import { createAttachedExecutionControl } from '../packages/cli/src/cli/attached-execution-control.js'
import { harness } from './fixtures/native-intermediary-harness.js'

it('releases an execution fence when its native control peer disappears', async () => {
  const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-peer-loss-'))
  const short = await mkdtemp('/tmp/cx-peer-loss-'), home = path.join(short, 'home')
  await symlink(root, home)
  await ensureHomeConfig(path.join(root, 'config.json'))
  let service: ChildProcess | undefined, owner: OwnerAdapterClient | undefined
  let app: Awaited<ReturnType<typeof harness>> | undefined
  let releasePin!: () => void, notifyPin!: () => void
  const holdPin = new Promise<void>(resolve => {
    releasePin = resolve
  })
  const pinned = new Promise<void>(resolve => {
    notifyPin = resolve
  })
  try {
    service = fork(path.resolve('tests/fixtures/owner-adapter-execution-service.ts'), [home, 'peer-loss'], {
      execArgv: ['--import', 'tsx'],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    })
    expect((await once(service, 'message'))[0]).toEqual({ ready: true })
    owner = await OwnerAdapterClient.connect({ homeDir: home, appId: 'codex', profileId: 'default', onLost() {} })
    expect(await owner.admit(async command => ({ ok: true, value: command.payload }))).toBe(true)
    const control = createAttachedExecutionControl({ homeDir: root, profileId: 'default', owner: () => owner })
    app = await harness()
    app.server.bindRemoteChatExecution(async value => {
      const result = await control(value)
      if (value.type === 'execution-queue-pin' && result === true) {
        notifyPin()
        await holdPin
      }
      return result
    })
    app.send({ id: 'initialize', method: 'initialize', params: { clientInfo: { name: 'synthetic', version: '1' } } })
    expect(JSON.parse(await app.read()).id).toBe('initialize')
    app.send({ method: 'initialized' })
    const request = app.server.nativeRequest('turn/start', {
      threadId: 'synthetic-thread',
      input: [{ type: 'text', text: 'synthetic', text_elements: [] }],
    }).catch(() => undefined)
    await pinned
    app.child.stdin.end()
    await once(app.child, 'exit')
    releasePin()
    const reply = once(service, 'message')
    service.send!({
      id: 'after-disconnect',
      operation: 'set',
      threadId: 'synthetic-thread',
      settings: { execution: 'read-only' },
      revision: 0,
    })
    const outcome = await Promise.race([reply, new Promise(resolve => setTimeout(() => resolve('blocked'), 1_000))])
    expect(Array.isArray(outcome) ? outcome[0] : outcome).toMatchObject({
      id: 'after-disconnect',
      result: { revision: 1 },
    })
    await request
  } finally {
    releasePin()
    await app?.close()
    await owner?.close()
    if (service?.connected) {
      const stopped = once(service, 'message')
      service.send!({ id: 'stop', operation: 'stop' })
      await stopped
    }
    if (service && service.exitCode === null) await once(service, 'exit')
    await rm(short, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)

it.each(['peer-only', 'owner-crash'] as const)(
  'keeps a written native operation unknown after %s and never replays it',
  async failure => {
    const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-peer-written-'))
    const short = await mkdtemp('/tmp/cx-peer-written-'), home = path.join(short, 'home')
    await symlink(root, home)
    await ensureHomeConfig(path.join(root, 'config.json'))
    let service: ChildProcess | undefined, owner: OwnerAdapterClient | undefined
    let app: Awaited<ReturnType<typeof harness>> | undefined
    try {
      service = fork(path.resolve('tests/fixtures/owner-adapter-execution-service.ts'), [home, 'peer-written'], {
        execArgv: ['--import', 'tsx'],
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      })
      expect((await once(service, 'message'))[0]).toEqual({ ready: true })
      owner = await OwnerAdapterClient.connect({ homeDir: home, appId: 'codex', profileId: 'default', onLost() {} })
      expect(await owner.admit(async command => ({ ok: true, value: command.payload }))).toBe(true)
      const control = createAttachedExecutionControl({ homeDir: root, profileId: 'default', owner: () => owner })
      const wire = path.join(root, 'synthetic-wire')
      app = await harness(undefined, 'native-peer-loss-app-server.mjs', undefined, { FIXTURE_WIRE_PATH: wire })
      app.server.bindRemoteChatExecution(control)
      app.send({ id: 'initialize', method: 'initialize', params: { clientInfo: { name: 'synthetic', version: '1' } } })
      expect(JSON.parse(await app.read()).id).toBe('initialize')
      app.send({ method: 'initialized' })
      const request = app.server.nativeRequest('turn/start', {
        threadId: 'synthetic-thread',
        input: [{ type: 'text', text: 'synthetic', text_elements: [] }],
      }).catch(() => undefined)
      await vi.waitFor(async () => expect(await readFile(wire, 'utf8')).toBe('one synthetic native write\n'))
      if (failure === 'owner-crash') {
        service.kill('SIGKILL')
        await once(service, 'exit')
        await owner.close().catch(() => undefined)
        owner = undefined
      }
      app.child.stdin.end()
      await once(app.child, 'exit')
      await request
      if (failure === 'owner-crash') {
        service = fork(path.resolve('tests/fixtures/owner-adapter-execution-service.ts'), [
          home,
          'peer-written-restart',
        ], {
          execArgv: ['--import', 'tsx'],
          stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        })
        expect((await once(service, 'message'))[0]).toEqual({ ready: true })
      }
      await vi.waitFor(async () => {
        const reply = once(service!, 'message')
        service!.send!({ id: 'read-unknown', operation: 'read', threadId: 'synthetic-thread' })
        expect((await reply)[0]).toMatchObject({ id: 'read-unknown', result: { code: 'NATIVE_EFFECT_UNCERTAIN' } })
      }, { timeout: 5_000 })
      expect(await readFile(wire, 'utf8')).toBe('one synthetic native write\n')
    } finally {
      await app?.close()
      await owner?.close()
      if (service?.connected) {
        const stopped = once(service, 'message')
        service.send!({ id: 'stop', operation: 'stop' })
        await stopped
      }
      if (service && service.exitCode === null) await once(service, 'exit')
      await rm(short, { recursive: true, force: true })
      await rm(root, { recursive: true, force: true })
    }
  },
  30_000,
)
