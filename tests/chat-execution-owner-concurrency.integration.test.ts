import { type ChildProcess, execFile, fork } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { deflateSync } from 'node:zlib'
import { expect, it, vi } from 'vitest'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ChatExecutionPreferences } from '../packages/cli/src/launcher/chat-execution-preferences.js'
import { harness } from './fixtures/native-intermediary-harness.js'
import { nativeUnmarkedImageAttemptAllowed } from '../packages/cli/src/launcher/native-image-capability.js'
import { createOwnerAdapterNativeExecution } from '../packages/cli/src/cli/owner-adapter-native-execution.js'
import { createAttachedExecutionControl } from '../packages/cli/src/cli/attached-execution-control.js'
import { OwnerAdapterClient } from '../packages/cli/src/cli/owner-adapter-client.js'

const exec = promisify(execFile)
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

it.each(['same-thread', 'different-threads'] as const)(
  'serializes independent owner writes without losing %s updates',
  async scenario => {
    const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-owner-writes-'))
    const file = path.join(root, 'execution.json'), configPath = path.join(root, 'config.json')
    await ensureHomeConfig(configPath)
    try {
      const run = (thread: string, execution: string) =>
        exec(process.execPath, [
          '--import',
          'tsx',
          path.resolve('tests/fixtures/chat-execution-owner-process.ts'),
          file,
          configPath,
          thread,
          execution,
          '0',
        ])
      const results = await Promise.allSettled([
        run('first-thread', 'read-only'),
        run(scenario === 'same-thread' ? 'first-thread' : 'second-thread', 'full-access'),
      ])
      expect(results.filter(item => item.status === 'fulfilled')).toHaveLength(scenario === 'same-thread' ? 1 : 2)
      if (scenario === 'same-thread') {
        expect(String((results.find(item => item.status === 'rejected') as PromiseRejectedResult).reason))
          .toContain('REVISION_CONFLICT')
      }
      const reopened = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
      expect(reopened.read('local', 'first-thread')?.revision).toBe(1)
      if (scenario === 'different-threads') expect(reopened.read('local', 'second-thread')?.revision).toBe(1)
      await reopened.close()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
)

it('the App owner sees a service owner save before preparing its next turn', async () => {
  const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-execution-owners-'))
  const file = path.join(root, 'execution.json')
  const configPath = path.join(root, 'config.json')
  const threadId = 'synthetic-thread'
  await ensureHomeConfig(configPath)
  const app = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
  try {
    await app.set('local', threadId, { execution: 'full-access', approval: 'never' }, 0)
    const child = await exec(process.execPath, [
      '--import',
      'tsx',
      path.resolve('tests/fixtures/chat-execution-owner-process.ts'),
      file,
      configPath,
      threadId,
      'read-only',
      '1',
    ])
    expect(JSON.parse(child.stdout)).toEqual({ revision: 2 })
    const prepared = await app.prepare('turn/start', { threadId })
    expect(prepared.params.sandboxPolicy).toMatchObject({ type: 'readOnly' })
    expect(app.read('local', threadId)).toMatchObject({ revision: 2, override: { execution: 'read-only' } })
    if (prepared.captureId) await app.abandon(prepared.captureId)
  } finally {
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})

it.skipIf(!process.env.CORDISX_SESSION_NATIVE_TEST_EXECUTABLE).each([
  'split-owner',
  'attached-without-local-owner',
  'attached-bridged',
  'attached-bridged-reverse',
  'attached-bridged-concurrent-save',
  'attached-bridged-reconnect',
  'attached-bridged-offline-observed',
  'attached-bridged-offline-conflict',
  'attached-bridged-socket',
  'attached-bridged-socket-restart',
  'attached-bridged-socket-restart-save',
  'attached-bridged-socket-conflict',
  'attached-bridged-socket-equal',
  'attached-bridged-socket-late-conflict',
])(
  'checks attached-owner routing against a real isolated app-server: %s',
  async mode => {
    const equal = mode === 'attached-bridged-socket-equal'
    const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-owner-native-'))
    const file = path.join(root, 'apps', 'codex', 'profiles', 'default', 'chat-execution.json')
    const configPath = path.join(root, 'config.json')
    await ensureHomeConfig(configPath)
    const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
    let requests = 0
    const imageBytes = syntheticPng().toString('base64')
    let imageObserved = false
    let requestShape: unknown
    const observedKeys = new Set<string>(), observedTypes = new Set<string>()
    const model = createServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const body = Buffer.concat(chunks).toString('utf8')
      imageObserved = body.includes(imageBytes)
      const inspect = (value: unknown): void => {
        if (Array.isArray(value)) return value.forEach(inspect)
        if (!value || typeof value !== 'object') return
        for (const [key, item] of Object.entries(value)) {
          if (key.toLowerCase().includes('image')) observedKeys.add(key)
          if (key === 'type' && typeof item === 'string') observedTypes.add(item)
          inspect(item)
        }
      }
      const parsed = JSON.parse(body)
      inspect(parsed)
      requestShape = {
        model: parsed.model,
        input: Array.isArray(parsed.input)
          ? parsed.input.map((entry: any) => ({
            type: entry.type,
            role: entry.role,
            content: Array.isArray(entry.content) ? entry.content.map((item: any) => item.type) : typeof entry.content,
            syntheticTextFlags: entry.role === 'user' && Array.isArray(entry.content)
              ? entry.content.map((item: any) =>
                typeof item.text === 'string'
                  ? {
                    synthetic: item.text === 'synthetic',
                    imageWord: /image/i.test(item.text),
                    length: item.text.length,
                    unsupported: /support/i.test(item.text),
                    failed: /fail|unable|could not|couldn't/i.test(item.text),
                    invalid: /invalid|error/i.test(item.text),
                    decode: /decod/i.test(item.text),
                    fetch: /fetch|download/i.test(item.text),
                    data: /data/i.test(item.text),
                    path: /path|file/i.test(item.text),
                    fixtureDiagnostic: item.text.length === 55 && /image/i.test(item.text)
                        && /fail|unable|could not|couldn't/i.test(item.text)
                      ? item.text
                      : undefined,
                  }
                  : {}
              )
              : [],
          }))
          : typeof parsed.input,
      }
      requests++
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      const emit = (event: Record<string, unknown>) =>
        response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      emit({ type: 'response.created', response: { id: `synthetic-${requests}`, status: 'in_progress', output: [] } })
      emit({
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
    if (!address || typeof address === 'string') throw new Error('Synthetic service unavailable')
    let app: Awaited<ReturnType<typeof harness>> | undefined
    let service: ChildProcess | undefined
    let serviceRead: (() => Promise<unknown>) | undefined
    let socketClient: OwnerAdapterClient | undefined
    let socketDirectory: string | undefined
    let restartSocketOwner: (() => Promise<void>) | undefined
    try {
      const imagePath = path.join(root, 'synthetic.png')
      await writeFile(imagePath, Buffer.from(imageBytes, 'base64'), { mode: 0o600 })
      const catalog = path.join(root, 'models.json')
      await writeFile(
        catalog,
        JSON.stringify({
          models: [{
            slug: 'fixture-model',
            display_name: 'Fixture model',
            description: 'Synthetic test model',
            input_modalities: ['text', 'image'],
            supported_in_api: true,
            visibility: 'list',
            priority: 0,
            shell_type: 'shell_command',
            base_instructions: 'Synthetic fixture.',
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
        { mode: 0o600 },
      )
      await writeFile(
        path.join(root, 'config.toml'),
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
          'request_max_retries=0',
        ].join('\n'),
        { mode: 0o600 },
      )
      app = await harness(undefined, undefined, undefined, {
        HOME: root,
        CODEX_HOME: root,
        FIXTURE_KEY: 'synthetic',
        NO_PROXY: '127.0.0.1,localhost',
        HTTP_PROXY: 'http://127.0.0.1:9',
        HTTPS_PROXY: 'http://127.0.0.1:9',
      }, { executable: process.env.CORDISX_SESSION_NATIVE_TEST_EXECUTABLE!, args: ['app-server', '--stdio'] })
      if (mode === 'split-owner') app.server.bindChatExecution(preferences)
      app.server.bindUnmarkedProviderGuard(async () => true)
      app.send({ id: 'initialize', method: 'initialize', params: { clientInfo: { name: 'synthetic', version: '1' } } })
      await vi.waitFor(async () => expect(JSON.parse(await app!.read()).id).toBe('initialize'), { timeout: 10_000 })
      app.send({ method: 'initialized' })
      const listed = await app.server.nativeRequest('model/list', { includeHidden: true, limit: 100 }) as any
      const fixtureModel = listed.data?.find((item: any) =>
        item.model === 'fixture-model' || item.id === 'fixture-model'
      )
      const modalities = fixtureModel?.inputModalities ?? fixtureModel?.input_modalities
      const created = await app.server.nativeRequest('thread/start', {
        cwd: root,
        model: 'fixture-model',
        modelProvider: 'fixture',
        approvalPolicy: 'never',
        sandbox: [
            'attached-bridged-offline-observed',
            'attached-bridged-offline-conflict',
            'attached-bridged-socket-conflict',
            'attached-bridged-socket-equal',
            'attached-bridged-socket-late-conflict',
          ]
            .includes(mode)
          ? 'read-only'
          : 'danger-full-access',
      }) as any
      const threadId = created.thread.id as string
      const native = app.server
      native.bindUnmarkedImageGuard(input =>
        nativeUnmarkedImageAttemptAllowed(
          async id => {
            const read = await native.nativeRequest('thread/read', {
              threadId: id,
              includeTurns: false,
            }) as typeof created
            return read.thread
          },
          async () => [{
            providerId: 'fixture',
            pluginId: 'fixture',
            defaultModelId: 'fixture-model',
            models: [{
              id: 'fixture-model',
              label: 'Fixture',
              aliases: [],
              supportsImageInput: modalities?.includes('image') === true,
            }],
          }],
          input,
        )
      )
      const reverse = mode === 'attached-bridged-reverse'
      await preferences.set(
        'local',
        threadId,
        {
          execution: reverse || (mode.endsWith('-conflict') || equal) ? 'read-only' : 'full-access',
          approval: 'never',
        },
        0,
      )
      if (
        [
          'attached-bridged-reconnect',
          'attached-bridged-offline-observed',
          'attached-bridged-offline-conflict',
          'attached-bridged-socket-conflict',
          'attached-bridged-socket-equal',
          'attached-bridged-socket-late-conflict',
        ].includes(mode)
      ) {
        const saved = await preferences.prepare('turn/start', { threadId })
        await preferences.complete(saved.captureId!, true, { turn: { id: 'synthetic-previous' } })
        await preferences.observe(threadId, {
          sandboxPolicy: { type: (mode.endsWith('-conflict') || equal) ? 'readOnly' : 'dangerFullAccess' },
          approvalPolicy: 'never',
        })
        expect(preferences.read('local', threadId)?.application).toBe('applied')
      }
      if (mode.startsWith('attached-bridged')) {
        const socketMode = [
          'attached-bridged-socket',
          'attached-bridged-socket-restart',
          'attached-bridged-socket-restart-save',
          'attached-bridged-socket-conflict',
          'attached-bridged-socket-equal',
          'attached-bridged-socket-late-conflict',
        ].includes(mode)
        let socketHome = root
        if (socketMode) {
          socketDirectory = await mkdtemp('/tmp/cx-socket-')
          socketHome = path.join(socketDirectory, 'home')
          await symlink(root, socketHome)
        }
        service = fork(
          path.resolve(
            socketMode
              ? 'tests/fixtures/owner-adapter-execution-service.ts'
              : 'tests/fixtures/chat-execution-owner-server.ts',
          ),
          socketMode ? [socketHome, 'fixture-owner'] : [file, configPath],
          {
            execArgv: ['--import', 'tsx'],
            stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
          },
        )
        expect((await once(service, 'message'))[0]).toEqual({ ready: true })
        let sequence = 0
        const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>()
        const handleOwnerMessage = (value: any) => {
          const waiter = pending.get(value.id)
          if (!waiter) return
          pending.delete(value.id)
          if (value.error) waiter.reject(new Error(value.error))
          else waiter.resolve(value.result)
        }
        service.on('message', handleOwnerMessage)
        const sendOwner = (request: Record<string, unknown>) => {
          const id = ++sequence
          return new Promise<unknown>((resolve, reject) => {
            pending.set(id, { resolve, reject })
            service!.send({ ...request, id })
          })
        }
        if (
          ![
            'attached-bridged-concurrent-save',
            'attached-bridged-reconnect',
            'attached-bridged-offline-observed',
            'attached-bridged-socket-late-conflict',
          ]
            .includes(mode)
        ) {
          await sendOwner({
            operation: 'set',
            threadId,
            settings: {
              execution: reverse || (mode.endsWith('-conflict') || equal) ? 'full-access' : 'read-only',
              approval: 'never',
            },
            revision: 1,
          })
        }
        serviceRead = async () => await sendOwner({ operation: 'read', threadId })
        const owner = {
          executionControl: (value: Record<string, unknown>) => sendOwner({ operation: 'control', value }),
        }
        const bridge = createOwnerAdapterNativeExecution({ owner: () => owner })
        const controller = new AbortController()
        let injected = false
        let connected = ![
          'attached-bridged-reconnect',
          'attached-bridged-offline-observed',
          'attached-bridged-offline-conflict',
          'attached-bridged-socket-conflict',
          'attached-bridged-socket-equal',
        ].includes(mode)
        if (socketMode) {
          socketClient = await OwnerAdapterClient.connect({
            homeDir: socketHome,
            appId: 'codex',
            profileId: 'default',
            onLost: () => {},
          })
          expect(await socketClient.admit(async command => ({ ok: true, value: command.payload }))).toBe(true)
        }
        let ownerClient = socketClient ?? {
          nativeExecution: (value: Record<string, unknown>) =>
            bridge(value, {
              rendererId: 'synthetic',
              secret: 'synthetic',
              signal: controller.signal,
              live: () => true,
              current: () => true,
            }),
        }
        const attached = createAttachedExecutionControl({
          homeDir: root,
          profileId: 'default',
          owner: () => connected ? ownerClient : undefined,
        })
        if (['attached-bridged-socket-restart', 'attached-bridged-socket-restart-save'].includes(mode)) {
          restartSocketOwner = async () => {
            const native = await app!.server.nativeRequest('thread/resume', { threadId }) as any
            expect(native.sandbox).toMatchObject({ type: 'readOnly' })
            expect(native.approvalPolicy).toBe('never')
            await ownerClient.nativeExecution({
              type: 'execution-observed',
              threadId,
              settings: { sandboxPolicy: native.sandbox, approvalPolicy: native.approvalPolicy },
            })
            await sendOwner({ operation: 'stop' })
            if (service?.exitCode === null) await once(service, 'exit')
            await socketClient?.close()
            connected = false
            await attached({ type: 'execution-observed', threadId, settings: { sandboxPolicy: { type: 'readOnly' } } })
            service = fork(path.resolve('tests/fixtures/owner-adapter-execution-service.ts'), [
              socketHome,
              'fixture-owner-next',
            ], {
              execArgv: ['--import', 'tsx'],
              stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
            })
            expect((await once(service, 'message'))[0]).toEqual({ ready: true })
            service.on('message', handleOwnerMessage)
            socketClient = await OwnerAdapterClient.connect({
              homeDir: socketHome,
              appId: 'codex',
              profileId: 'default',
              onLost: () => {},
            })
            expect(await socketClient.admit(async command => ({ ok: true, value: command.payload }))).toBe(true)
            ownerClient = socketClient
            connected = true
            if (mode === 'attached-bridged-socket-restart-save') {
              await sendOwner({
                operation: 'set',
                threadId,
                settings: { execution: 'full-access', approval: 'never' },
                revision: 2,
              })
            }
          }
        }
        if (
          mode === 'attached-bridged-offline-observed'
          || (mode.endsWith('-conflict') || equal) && mode !== 'attached-bridged-socket-late-conflict'
        ) {
          await attached({ type: 'execution-observed', threadId, settings: { sandboxPolicy: { type: 'readOnly' } } })
          connected = true
        }
        app.server.bindRemoteChatExecution(async value => {
          const result = await attached(value)
          if (
            ['attached-bridged-concurrent-save', 'attached-bridged-reconnect', 'attached-bridged-socket-late-conflict']
              .includes(mode)
            && value.type === 'execution-prepare' && !injected
          ) {
            injected = true
            await sendOwner({
              operation: 'set',
              threadId,
              settings: {
                execution: mode === 'attached-bridged-socket-late-conflict' ? 'full-access' : 'read-only',
                approval: 'never',
              },
              revision: 1,
            })
            connected = true
            if (mode === 'attached-bridged-socket-late-conflict') {
              connected = false
              await attached({
                type: 'execution-observed',
                threadId,
                settings: { sandboxPolicy: { type: 'readOnly' } },
              })
              connected = true
            }
          }
          return result
        })
      } else {
        await exec(process.execPath, [
          '--import',
          'tsx',
          path.resolve('tests/fixtures/chat-execution-owner-process.ts'),
          file,
          configPath,
          threadId,
          'read-only',
          '1',
        ])
      }
      app.send({
        id: 'turn',
        method: 'turn/start',
        params: {
          threadId,
          input: [
            { type: 'text', text: 'synthetic', text_elements: [] },
            ...(['attached-bridged-concurrent-save', 'attached-without-local-owner', 'attached-bridged-socket-equal']
                .includes(mode)
              ? [{ type: 'localImage', path: imagePath }]
              : []),
          ],
          ...([
              'attached-bridged-offline-observed',
              'attached-bridged-offline-conflict',
              'attached-bridged-socket-conflict',
              'attached-bridged-socket-late-conflict',
            ].includes(mode)
            ? {}
            : {
              sandboxPolicy: { type: reverse ? 'readOnly' : 'dangerFullAccess' },
            }),
          approvalPolicy: 'never',
        },
      })
      let receipt: any
      for (let i = 0; i < 1000; i++) {
        const frame = JSON.parse(await app.read(10_000))
        if (frame.id === 'turn') {
          receipt = frame
          break
        }
      }
      if (equal || mode.endsWith('-conflict')) {
        expect(receipt?.error).toMatchObject({ data: { code: 'CX-SEND-EXECUTION-STATE' } })
        expect(requests).toBe(0)
        expect(await serviceRead!()).toMatchObject({ revision: 2, application: 'saved' })
        return
      }
      expect(receipt?.error).toBeUndefined()
      await vi.waitFor(() => expect(requests).toBe(1), { timeout: 10_000 })
      const read = await app.server.nativeRequest('thread/read', { threadId, includeTurns: false }) as any
      let context: any
      let rolloutImage = false
      await vi.waitFor(async () => {
        const raw = await readFile(read.thread.path, 'utf8')
        rolloutImage = raw.includes(imageBytes)
        const lines = raw.trim().split('\n')
        context = lines.map(line => JSON.parse(line)).find(item => item.type === 'turn_context')?.payload
        expect(context).toBeDefined()
      }, { timeout: 10_000 })
      if (
        ['attached-bridged-concurrent-save', 'attached-without-local-owner'].includes(mode)
      ) {
        expect(
          imageObserved,
          JSON.stringify({
            keys: [...observedKeys],
            types: [...observedTypes],
            modalities,
            rolloutImage,
            requestShape,
          }),
        ).toBe(true)
      }
      // The deliberately unconnected control is the old unsafe negative control, not the attached production path.
      expect(context.sandbox_policy?.type).toBe(
        reverse || mode === 'attached-without-local-owner' ? 'danger-full-access' : 'read-only',
      )
      if (serviceRead) {
        await vi.waitFor(async () => {
          const saved = await serviceRead!()
          if (mode === 'attached-bridged-offline-observed') {
            expect(saved).toMatchObject({ application: 'unknown', nativeObservationUnknown: true })
            expect((saved as any).effective).not.toHaveProperty('sandbox')
            return
          }
          expect(saved).toMatchObject({
            revision: 2,
            override: { execution: reverse ? 'full-access' : 'read-only' },
          })
          expect(['submitted', 'applied']).toContain((saved as any).application)
        })
      }
      if (restartSocketOwner) {
        await vi.waitFor(async () => {
          const current = await app!.server.nativeRequest('thread/read', { threadId, includeTurns: false }) as any
          expect(current.thread.status.type).toBe('idle')
        }, { timeout: 10_000 })
        await restartSocketOwner()
        app.send({
          id: 'turn-after-restart',
          method: 'turn/start',
          params: {
            threadId,
            input: [{ type: 'text', text: 'synthetic after restart', text_elements: [] }],
          },
        })
        let next: any
        for (let i = 0; i < 1000; i++) {
          const frame = JSON.parse(await app.read(10_000))
          if (frame.id === 'turn-after-restart') {
            next = frame
            break
          }
        }
        expect(next?.error).toBeUndefined()
        expect(next?.result?.turn?.id).toBeTypeOf('string')
        await vi.waitFor(() => expect(requests).toBe(2), { timeout: 10_000 })
        await vi.waitFor(async () => {
          const lines = (await readFile(read.thread.path, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
          const contexts = lines.filter(item => item.type === 'turn_context')
          expect(contexts).toHaveLength(2)
          expect(contexts.at(-1)?.payload?.sandbox_policy?.type)
            .toBe(mode === 'attached-bridged-socket-restart-save' ? 'danger-full-access' : 'read-only')
        }, { timeout: 10_000 })
        await vi.waitFor(async () => {
          const current = await serviceRead!()
          if (mode === 'attached-bridged-socket-restart-save') {
            expect(current).toMatchObject({ revision: 3, override: { execution: 'full-access' } })
            expect((current as any).nativeObservationUnknown).toBeUndefined()
          } else expect(current).toMatchObject({ application: 'unknown', nativeObservationUnknown: true })
        }, { timeout: 10_000 })
      }
    } finally {
      await app?.close()
      await socketClient?.close()
      if (service?.connected) service.disconnect()
      if (service && service.exitCode === null) await once(service, 'exit')
      await preferences.close()
      model.closeAllConnections()
      await new Promise<void>(resolve => model.close(() => resolve()))
      await rm(root, { recursive: true, force: true })
      if (socketDirectory) await rm(socketDirectory, { recursive: true, force: true })
    }
  },
  60_000,
)

it.skipIf(!process.env.CORDISX_SESSION_NATIVE_TEST_EXECUTABLE).each(['read-only', 'full-access'] as const)(
  'recomputes a new thread execution default changed by a second owner to %s before the native write',
  async target => {
    const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-creation-owner-'))
    const file = path.join(root, 'apps', 'codex', 'profiles', 'default', 'chat-execution.json')
    const configPath = path.join(root, 'config.json')
    await ensureHomeConfig(configPath)
    const appOwner = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
    await appOwner.setDefaults(
      { execution: target === 'read-only' ? 'full-access' : 'read-only', approval: 'never' },
      0,
    )
    const serviceOwner = fork(path.resolve('tests/fixtures/chat-execution-owner-server.ts'), [file, configPath], {
      execArgv: ['--import', 'tsx'],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    })
    expect((await once(serviceOwner, 'message'))[0]).toEqual({ ready: true })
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
      let changed = false
      let prepares = 0
      app.server.bindRemoteChatExecution(async value => {
        const { nativeExecutionControl } = await import('../packages/cli/src/launcher/native-execution-control.js')
        const result = await nativeExecutionControl(value, appOwner)
        if (value.type === 'execution-prepare' && value.method === 'thread/start') {
          prepares++
          if (!changed) {
            changed = true
            serviceOwner.send({
              id: 1,
              operation: 'set-defaults',
              settings: { execution: target, approval: 'never' },
              revision: 1,
            })
            expect((await once(serviceOwner, 'message'))[0]).toMatchObject({ id: 1, result: { revision: 2 } })
          }
        }
        return result
      })
      app.send({ id: 'initialize', method: 'initialize', params: { clientInfo: { name: 'synthetic', version: '1' } } })
      await vi.waitFor(async () => expect(JSON.parse(await app!.read()).id).toBe('initialize'), { timeout: 10_000 })
      app.send({ method: 'initialized' })
      app.send({
        id: 'new-thread',
        method: 'thread/start',
        params: { cwd: root, model: 'fixture-model', modelProvider: 'fixture' },
      })
      let response: any
      for (let i = 0; i < 1000; i++) {
        const frame = JSON.parse(await app.read(10_000))
        if (frame.id === 'new-thread') {
          response = frame
          break
        }
      }
      expect(response?.error).toBeUndefined()
      expect(response?.result?.thread?.id).toBeTypeOf('string')
      expect(response?.result?.sandbox).toMatchObject({
        type: target === 'read-only' ? 'readOnly' : 'dangerFullAccess',
      })
      expect(prepares).toBe(2)
    } finally {
      await app?.close()
      await appOwner.close()
      if (serviceOwner.connected) serviceOwner.disconnect()
      if (serviceOwner.exitCode === null) await once(serviceOwner, 'exit')
      await rm(root, { recursive: true, force: true })
    }
  },
  60_000,
)
