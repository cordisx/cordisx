import { type ChildProcess, fork, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { deflateSync } from 'node:zlib'
import { expect, it, vi } from 'vitest'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { OwnerAdapterClient } from '../packages/cli/src/cli/owner-adapter-client.js'
import { createAttachedExecutionControl } from '../packages/cli/src/cli/attached-execution-control.js'
import { prepareNativeSubmissionBootstrap } from '../packages/cli/src/launcher/native-submission-composition.js'

function syntheticPng(): Buffer {
  const crc32 = (data: Buffer) => {
    let crc = 0xffffffff
    for (const byte of data) {
      crc ^= byte
      for (let i = 0; i < 8; i++) crc = crc >>> 1 ^ (crc & 1 ? 0xedb88320 : 0)
    }
    return (crc ^ 0xffffffff) >>> 0
  }
  const chunk = (tag: string, data: Buffer) => {
    const type = Buffer.from(tag), head = Buffer.alloc(4), tail = Buffer.alloc(4)
    head.writeUInt32BE(data.length)
    tail.writeUInt32BE(crc32(Buffer.concat([type, data])))
    return Buffer.concat([head, type, data, tail])
  }
  const pixels = Buffer.alloc(4 * (4 * 3 + 1))
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) {
      const i = y * 13 + 1 + x * 3
      pixels[i] = 37
      pixels[i + 1] = 141
      pixels[i + 2] = 205
    }
  }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.from('00000004000000040802000000', 'hex')),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

const configuredCodex = process.env.CORDISX_SESSION_NATIVE_TEST_EXECUTABLE
const bundleMarker = `${path.sep}Contents${path.sep}Resources${path.sep}`
const bundleIndex = configuredCodex?.indexOf(bundleMarker) ?? -1
const bundle = bundleIndex < 0 ? undefined : configuredCodex!.slice(0, bundleIndex)
const desktop = process.env.CORDISX_TEST_DESKTOP_EXECUTABLE
  ?? (bundle ? path.join(bundle, 'Contents', 'MacOS', path.basename(bundle, '.app')) : undefined)

it.skipIf(!configuredCodex || !desktop)(
  'uses the production native bootstrap with a separate attached execution owner and actual app-server',
  async () => {
    const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-owner-bootstrap-'))
    const socketDirectory = await mkdtemp('/tmp/cx-owner-bootstrap-')
    const home = path.join(socketDirectory, 'home')
    await symlink(root, home)
    const codexHome = path.join(root, 'codex')
    await mkdir(codexHome)
    const wireTrace = path.join(root, 'synthetic-wire.jsonl')
    const proxy = path.join(root, 'native-wire-proxy.mjs')
    await writeFile(
      proxy,
      `#!${process.execPath}
` + [
        "import { spawn } from 'node:child_process'",
        "import { appendFileSync } from 'node:fs'",
        "import { createInterface } from 'node:readline'",
        `const child = spawn(${
          JSON.stringify(configuredCodex)
        }, process.argv.slice(2), { stdio: ['pipe', 'pipe', 'inherit'] })`,
        'child.stdout.pipe(process.stdout)',
        "createInterface({ input: process.stdin }).on('line', line => {",
        "  try { const frame = JSON.parse(line); if (frame.method === 'thread/resume')",
        `    appendFileSync(${
          JSON.stringify(wireTrace)
        }, JSON.stringify({ id: frame.id, approval: frame.params?.approvalPolicy }) + '\\n')`,
        '  } catch {}',
        "  child.stdin.write(line + '\\n')",
        "}).on('close', () => child.stdin.end())",
        "process.on('SIGTERM', () => child.kill('SIGTERM'))",
        "child.on('close', code => { process.exit(code ?? 1) })",
      ].join('\n'),
      { mode: 0o700 },
    )
    await chmod(proxy, 0o700)
    await ensureHomeConfig(path.join(root, 'config.json'))
    const image = syntheticPng()
    const imagePath = path.join(root, 'synthetic.png')
    await writeFile(imagePath, image)
    let requests = 0, imageObserved = false
    const model = createServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      imageObserved = Buffer.concat(chunks).toString().includes(image.toString('base64'))
      requests++
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      const event = (value: Record<string, unknown>) =>
        response.write(`event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`)
      event({ type: 'response.created', response: { id: `synthetic-${requests}`, status: 'in_progress', output: [] } })
      event({
        type: 'response.completed',
        response: {
          id: `synthetic-${requests}`,
          object: 'response',
          status: 'completed',
          output: [],
          usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
        },
      })
      response.end()
    })
    await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve))
    const address = model.address()
    if (!address || typeof address === 'string') throw new Error('Synthetic model unavailable')
    let service: ChildProcess | undefined, child: ChildProcess | undefined, owner: OwnerAdapterClient | undefined
    let bootstrap: Awaited<ReturnType<typeof prepareNativeSubmissionBootstrap>> | undefined
    let composition: Awaited<ReturnType<NonNullable<typeof bootstrap>['complete']>> | undefined
    try {
      const catalog = path.join(root, 'models.json')
      await writeFile(
        catalog,
        JSON.stringify({
          models: [{
            slug: 'fixture-model',
            display_name: 'Fixture',
            description: 'Synthetic',
            input_modalities: ['text', 'image'],
            supported_in_api: true,
            visibility: 'list',
            priority: 0,
            shell_type: 'shell_command',
            base_instructions: 'Synthetic.',
            supported_reasoning_levels: [],
            experimental_supported_tools: [],
            supports_reasoning_summaries: false,
            supports_reasoning_summary_parameter: false,
            support_verbosity: false,
            supports_parallel_tool_calls: false,
            requires_sandboxed_review: false,
            truncation_policy: { mode: 'tokens', limit: 10000 },
          }],
        }),
      )
      await writeFile(
        path.join(codexHome, 'config.toml'),
        [
          'model_provider="fixture"',
          'model="fixture-model"',
          `model_catalog_json=${JSON.stringify(catalog)}`,
          '[model_providers.fixture]',
          'name="fixture"',
          `base_url="http://127.0.0.1:${address.port}/v1"`,
          'env_key="FIXTURE_KEY"',
          'wire_api="responses"',
          'stream_max_retries=0',
        ].join('\n'),
      )
      service = fork(path.resolve('tests/fixtures/owner-adapter-execution-service.ts'), [home, 'bootstrap-owner'], {
        execArgv: ['--import', 'tsx'],
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      })
      expect((await once(service, 'message'))[0]).toEqual({ ready: true })
      owner = await OwnerAdapterClient.connect({ homeDir: home, appId: 'codex', profileId: 'default', onLost() {} })
      expect(await owner.admit(async command => ({ ok: true, value: command.payload }))).toBe(true)
      const attachedControl = createAttachedExecutionControl({
        homeDir: root,
        profileId: 'default',
        owner: () => owner?.nativeExecutionAvailable() ? owner : undefined,
      })
      let changeDuringResume = false
      const executionTrace: unknown[] = []
      const ownerExecutionControl = async (value: Record<string, unknown>) => {
        const result = await attachedControl(value)
        executionTrace.push({
          type: value.type,
          method: value.method,
          approval: (result as any)?.fields?.approvalPolicy,
        })
        if (changeDuringResume && value.type === 'execution-prepare' && value.method === 'thread/resume') {
          changeDuringResume = false
          if (!service) throw new Error('synthetic owner unavailable')
          const updated = once(service, 'message')
          service.send!({
            id: 'concurrent-resume-set',
            operation: 'set',
            threadId: (value.params as any).threadId,
            settings: { execution: 'read-only', approval: 'on-request' },
            revision: 5,
          })
          expect((await updated)[0]).toMatchObject({ id: 'concurrent-resume-set', result: { revision: 6 } })
        }
        return result
      }
      bootstrap = await prepareNativeSubmissionBootstrap(desktop!, {
        cacheDirectory: path.join(root, 'adapter-cache'),
        environment: { HOME: root, CORDISX_HOME: root, CODEX_HOME: codexHome },
      })
      composition = await bootstrap.complete(
        {
          nativeProviderIds: [],
          prepareNativeConnection() {
            throw new Error('no synthetic managed service')
          },
        },
        codexHome,
        {
          nativeClientScope: { homeDir: root, profileId: 'default' },
          ownerExecutionControl,
          nativeModelDiscovery: false,
        },
      )
      expect(await realpath(composition.environment.CORDISX_NATIVE_REAL_CODEX_PATH!)).toBe(
        await realpath(configuredCodex!),
      )
      child = spawn(composition.environment.CODEX_CLI_PATH!, ['app-server', '--stdio'], {
        env: {
          PATH: process.env.PATH,
          HOME: root,
          CORDISX_HOME: root,
          CODEX_HOME: codexHome,
          FIXTURE_KEY: 'synthetic',
          NO_PROXY: '127.0.0.1,localhost',
          ...composition.environment,
          CORDISX_NATIVE_REAL_CODEX_PATH: proxy,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const frames: any[] = []
      createInterface({ input: child.stdout! }).on('line', line => frames.push(JSON.parse(line)))
      const read = async (id: string) => {
        await vi.waitFor(() => expect(frames.some(frame => frame.id === id)).toBe(true), { timeout: 15_000 })
        return frames.find(frame => frame.id === id)
      }
      const send = (value: unknown) => child!.stdin!.write(JSON.stringify(value) + '\n')
      send({ id: 'initialize', method: 'initialize', params: { clientInfo: { name: 'synthetic', version: '1' } } })
      expect((await read('initialize')).error).toBeUndefined()
      send({ method: 'initialized' })
      send({
        id: 'thread',
        method: 'thread/start',
        params: {
          cwd: root,
          model: 'fixture-model',
          modelProvider: 'fixture',
          sandbox: 'danger-full-access',
          approvalPolicy: 'never',
        },
      })
      const started = await read('thread')
      expect(started.error).toBeUndefined()
      const threadId = started.result.thread.id as string
      service.send!({
        id: 'set',
        operation: 'set',
        threadId,
        settings: { execution: 'read-only', approval: 'never' },
        revision: 0,
      })
      expect((await once(service, 'message'))[0]).toMatchObject({ id: 'set', result: { revision: 1 } })
      send({
        id: 'turn',
        method: 'turn/start',
        params: {
          threadId,
          model: 'fixture-model',
          approvalPolicy: 'never',
          sandboxPolicy: { type: 'dangerFullAccess' },
          input: [{ type: 'text', text: 'synthetic', text_elements: [] }, { type: 'localImage', path: imagePath }],
        },
      })
      const turn = await read('turn')
      expect(turn.error).toBeUndefined()
      await vi.waitFor(() => expect(requests).toBe(1), { timeout: 15_000 })
      expect(imageObserved).toBe(true)
      send({ id: 'read', method: 'thread/read', params: { threadId, includeTurns: false } })
      const thread = await read('read')
      await vi.waitFor(async () => {
        const records = (await readFile(thread.result.thread.path, 'utf8')).trim().split('\n').map(line =>
          JSON.parse(line)
        )
        expect(records.find(item => item.type === 'turn_context')?.payload?.sandbox_policy?.type).toBe('read-only')
      }, { timeout: 15_000 })
      await vi.waitFor(() => expect(frames.some(frame => frame.method === 'turn/completed')).toBe(true), {
        timeout: 15_000,
      })
      const stopped = once(service, 'message')
      service.send!({ id: 'stop', operation: 'stop' })
      expect((await stopped)[0]).toMatchObject({ id: 'stop', result: true })
      if (service.exitCode === null) await once(service, 'exit')
      await owner.close()
      owner = undefined
      await ownerExecutionControl({
        type: 'execution-observed',
        threadId,
        settings: { sandboxPolicy: { type: 'readOnly' } },
      })
      service = fork(path.resolve('tests/fixtures/owner-adapter-execution-service.ts'), [
        home,
        'bootstrap-owner-restarted',
      ], {
        execArgv: ['--import', 'tsx'],
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      })
      expect((await once(service, 'message'))[0]).toEqual({ ready: true })
      owner = await OwnerAdapterClient.connect({ homeDir: home, appId: 'codex', profileId: 'default', onLost() {} })
      expect(await owner.admit(async command => ({ ok: true, value: command.payload }))).toBe(true)
      service.send!({
        id: 'set-after-restart',
        operation: 'set',
        threadId,
        settings: { execution: 'full-access', approval: 'never' },
        revision: 1,
      })
      expect((await once(service, 'message'))[0]).toMatchObject({ id: 'set-after-restart', result: { revision: 2 } })
      send({
        id: 'turn-after-restart',
        method: 'turn/start',
        params: {
          threadId,
          model: 'fixture-model',
          approvalPolicy: 'never',
          sandboxPolicy: { type: 'readOnly', networkAccess: false },
          input: [{ type: 'text', text: 'synthetic after restart', text_elements: [] }],
        },
      })
      expect((await read('turn-after-restart')).error).toBeUndefined()
      await vi.waitFor(() => expect(requests).toBe(2), { timeout: 15_000 })
      await vi.waitFor(async () => {
        const records = (await readFile(thread.result.thread.path, 'utf8')).trim().split('\n').map(line =>
          JSON.parse(line)
        )
        const contexts = records.filter(item => item.type === 'turn_context')
        expect(contexts.map(item => item.payload?.sandbox_policy?.type)).toEqual(['read-only', 'danger-full-access'])
      }, { timeout: 15_000 })
      await vi.waitFor(() => expect(frames.filter(frame => frame.method === 'turn/completed')).toHaveLength(2), {
        timeout: 15_000,
      })
      service.send!({
        id: 'pending-before-disconnect',
        operation: 'set',
        threadId,
        settings: { execution: 'read-only', approval: 'never' },
        revision: 2,
      })
      expect((await once(service, 'message'))[0]).toMatchObject({
        id: 'pending-before-disconnect',
        result: { revision: 3 },
      })
      const stoppedAgain = once(service, 'message')
      service.send!({ id: 'stop-again', operation: 'stop' })
      expect((await stoppedAgain)[0]).toMatchObject({ id: 'stop-again', result: true })
      if (service.exitCode === null) await once(service, 'exit')
      await owner.close()
      owner = undefined
      const unavailable = {
        id: 'turn-while-offline',
        method: 'turn/start',
        params: {
          threadId,
          model: 'fixture-model',
          sandboxPolicy: { type: 'dangerFullAccess' },
          input: [{ type: 'text', text: 'synthetic pending', text_elements: [] }, {
            type: 'localImage',
            path: imagePath,
          }],
        },
      }
      const original = structuredClone(unavailable)
      send(unavailable)
      expect((await read('turn-while-offline')).error).toBeUndefined()
      expect(unavailable).toEqual(original)
      await vi.waitFor(() => expect(requests).toBe(3), { timeout: 15_000 })
      await vi.waitFor(() => expect(frames.filter(frame => frame.method === 'turn/completed')).toHaveLength(3), {
        timeout: 15_000,
      })
      service = fork(
        path.resolve('tests/fixtures/owner-adapter-execution-service.ts'),
        [home, 'bootstrap-owner-final'],
        {
          execArgv: ['--import', 'tsx'],
          stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        },
      )
      expect((await once(service, 'message'))[0]).toEqual({ ready: true })
      owner = await OwnerAdapterClient.connect({ homeDir: home, appId: 'codex', profileId: 'default', onLost() {} })
      expect(await owner.admit(async command => ({ ok: true, value: command.payload }))).toBe(true)
      service.send!({ id: 'read-pending', operation: 'read', threadId })
      expect((await once(service, 'message'))[0]).toMatchObject({
        id: 'read-pending',
        result: { revision: 3, application: 'saved', override: { execution: 'read-only' } },
      })
      await new Promise(resolve => setTimeout(resolve, 300))
      expect(requests).toBe(3)
      service.send!({
        id: 'clear-pending',
        operation: 'set',
        threadId,
        settings: { execution: 'inherit', approval: 'inherit' },
        revision: 3,
      })
      expect((await once(service, 'message'))[0]).toMatchObject({ id: 'clear-pending', result: { revision: 4 } })
      const stoppedFinal = once(service, 'message')
      service.send!({ id: 'stop-final', operation: 'stop' })
      expect((await stoppedFinal)[0]).toMatchObject({ id: 'stop-final', result: true })
      if (service.exitCode === null) await once(service, 'exit')
      await owner.close()
      owner = undefined
      send({
        id: 'native-while-offline',
        method: 'turn/start',
        params: {
          threadId,
          model: 'fixture-model',
          approvalPolicy: 'never',
          sandboxPolicy: { type: 'readOnly', networkAccess: false },
          input: [{ type: 'text', text: 'synthetic offline', text_elements: [] }],
        },
      })
      expect((await read('native-while-offline')).error).toBeUndefined()
      await vi.waitFor(() => expect(requests).toBe(4), { timeout: 15_000 })
      await vi.waitFor(async () => {
        const records = (await readFile(thread.result.thread.path, 'utf8')).trim().split('\n').map(line =>
          JSON.parse(line)
        )
        const contexts = records.filter(item => item.type === 'turn_context')
        expect(contexts.map(item => item.payload?.sandbox_policy?.type)).toEqual([
          'read-only',
          'danger-full-access',
          'danger-full-access',
          'read-only',
        ])
      }, { timeout: 15_000 })
      await vi.waitFor(() => expect(frames.filter(frame => frame.method === 'turn/completed')).toHaveLength(4), {
        timeout: 15_000,
      })
      service = fork(path.resolve('tests/fixtures/owner-adapter-execution-service.ts'), [
        home,
        'bootstrap-owner-resume',
      ], {
        execArgv: ['--import', 'tsx'],
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      })
      expect((await once(service, 'message'))[0]).toEqual({ ready: true })
      owner = await OwnerAdapterClient.connect({ homeDir: home, appId: 'codex', profileId: 'default', onLost() {} })
      expect(await owner.admit(async command => ({ ok: true, value: command.payload }))).toBe(true)
      service.send!({
        id: 'before-resume',
        operation: 'set',
        threadId,
        settings: { execution: 'read-only', approval: 'never' },
        revision: 4,
      })
      expect((await once(service, 'message'))[0]).toMatchObject({ id: 'before-resume', result: { revision: 5 } })
      changeDuringResume = true
      send({ id: 'racing-resume', method: 'thread/resume', params: { threadId, approvalPolicy: 'never' } })
      const resumed = await read('racing-resume')
      expect(resumed.error).toBeUndefined()
      const wire = (await readFile(wireTrace, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
      expect(wire.find(frame => frame.id === 'racing-resume')).toMatchObject({ approval: 'on-request' })
      // Native currently returns its existing policy for an already-loaded thread.
      expect(resumed.result.approvalPolicy).toBe('never')
      expect(executionTrace).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'execution-prepare', method: 'thread/resume', approval: 'on-request' }),
        expect.objectContaining({ type: 'execution-queue-pin' }),
      ]))
      expect(requests).toBe(4)
      await vi.waitFor(async () => {
        const received = once(service!, 'message')
        service!.send!({ id: 'read-submitted', operation: 'read', threadId })
        const reply = (await received)[0] as any
        expect(reply.result).toMatchObject({
          revision: 6,
          application: 'submitted',
          override: { approval: 'on-request' },
        })
        expect(reply.result.appliedRevision).not.toBe(6)
      }, { timeout: 10_000 })
      const stopAfterResume = once(service, 'message')
      service.send!({ id: 'stop-after-resume', operation: 'stop' })
      expect((await stopAfterResume)[0]).toMatchObject({ id: 'stop-after-resume', result: true })
      if (service.exitCode === null) await once(service, 'exit')
      await owner.close()
      owner = undefined
      await attachedControl({ type: 'execution-observed', threadId, settings: { approvalPolicy: 'never' } })
      service = fork(path.resolve('tests/fixtures/owner-adapter-execution-service.ts'), [
        home,
        'bootstrap-owner-conflict',
      ], {
        execArgv: ['--import', 'tsx'],
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      })
      expect((await once(service, 'message'))[0]).toEqual({ ready: true })
      owner = await OwnerAdapterClient.connect({ homeDir: home, appId: 'codex', profileId: 'default', onLost() {} })
      expect(await owner.admit(async command => ({ ok: true, value: command.payload }))).toBe(true)
      const conflicting = {
        id: 'after-resume-conflict',
        method: 'turn/start',
        params: {
          threadId,
          approvalPolicy: 'never',
          input: [{ type: 'text', text: 'synthetic pending', text_elements: [] }, {
            type: 'localImage',
            path: imagePath,
          }],
        },
      }
      const conflictingOriginal = structuredClone(conflicting)
      send(conflicting)
      expect((await read('after-resume-conflict')).error).toMatchObject({ data: { code: 'CX-SEND-EXECUTION-STATE' } })
      expect(conflicting).toEqual(conflictingOriginal)
      expect(requests).toBe(4)
      service.send!({
        id: 'new-explicit-choice',
        operation: 'set',
        threadId,
        settings: { execution: 'read-only', approval: 'on-request' },
        revision: 6,
      })
      expect((await once(service, 'message'))[0]).toMatchObject({ id: 'new-explicit-choice', result: { revision: 7 } })
      send({
        id: 'turn-after-resume',
        method: 'turn/start',
        params: {
          threadId,
          model: 'fixture-model',
          approvalPolicy: 'never',
          input: [{ type: 'text', text: 'synthetic after resume', text_elements: [] }],
        },
      })
      expect((await read('turn-after-resume')).error).toBeUndefined()
      await vi.waitFor(() => expect(requests).toBe(5), { timeout: 15_000 })
      await vi.waitFor(async () => {
        const records = (await readFile(thread.result.thread.path, 'utf8')).trim().split('\n').map(line =>
          JSON.parse(line)
        )
        expect(records.filter(item => item.type === 'turn_context').at(-1)?.payload?.approval_policy).toBe('on-request')
      }, { timeout: 15_000 })
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        const closed = once(child, 'close')
        child.kill('SIGTERM')
        await closed
      }
      await composition?.close()
      await bootstrap?.close()
      await owner?.close()
      if (service?.connected) service.disconnect()
      if (service && service.exitCode === null) await once(service, 'exit')
      model.closeAllConnections()
      await new Promise<void>(resolve => model.close(() => resolve()))
      await rm(socketDirectory, { recursive: true, force: true })
      await rm(root, { recursive: true, force: true })
    }
  },
  60_000,
)
