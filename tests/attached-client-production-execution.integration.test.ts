import { type ChildProcess, fork, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { expect, it, vi } from 'vitest'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import * as clientService from '../packages/cli/src/cli/client-service-owner.js'
import { prepareCliCommand } from '../packages/cli/src/cli/run-command-dispatch.js'
import { runServiceAttachedClient } from '../packages/cli/src/cli/run-service-attached-client.js'

const configuredCodex = process.env.CORDISX_SESSION_NATIVE_TEST_EXECUTABLE
const desktop = '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT'

it.skipIf(!configuredCodex)('wires the production attached client to an isolated owner without a Desktop', async () => {
  const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-production-attached-'))
  const socketDirectory = await mkdtemp('/tmp/cx-production-attached-')
  const home = path.join(socketDirectory, 'home')
  const codexHome = path.join(root, 'codex')
  await mkdir(home, { mode: 0o700 })
  await mkdir(codexHome)
  await ensureHomeConfig(path.join(home, 'config.json'))
  let service: ChildProcess | undefined, child: ChildProcess | undefined, requests = 0
  const model = createServer(async (request, response) => {
    for await (const _chunk of request) { /* consume only synthetic fixture data */ }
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
  const ensure = vi.spyOn(clientService, 'ensureClientService').mockResolvedValue(undefined)
  try {
    const address = model.address()
    if (!address || typeof address === 'string') throw new Error('Synthetic model unavailable')
    await writeFile(
      path.join(codexHome, 'config.toml'),
      [
        'model_provider="fixture"',
        'model="fixture-model"',
        '[model_providers.fixture]',
        'name="fixture"',
        `base_url="http://127.0.0.1:${address.port}/v1"`,
        'env_key="FIXTURE_KEY"',
        'wire_api="responses"',
        'stream_max_retries=0',
      ].join('\n'),
    )
    service = fork(path.resolve('tests/fixtures/owner-adapter-execution-service.ts'), [
      home,
      'production-owner',
      'without-desktop-cdp',
    ], {
      execArgv: ['--import', 'tsx'],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    })
    expect((await once(service, 'message'))[0]).toEqual({ ready: true })
    expect(service.pid).not.toBe(process.pid)
    const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('CORDISX_')))
    const runtime = {
      cwd: root,
      env: { ...environment, HOME: root, CORDISX_HOME: home, CODEX_HOME: codexHome, FIXTURE_KEY: 'synthetic' },
      internalNativeSubmissionPlatform: 'darwin' as const,
      stdout: () => {},
      internalRunInjectedHost: async (input: any) => {
        expect(input.environment.CODEX_CLI_PATH).toBeTruthy()
        await input.onReady?.()
        child = spawn(input.environment.CODEX_CLI_PATH, ['app-server', '--stdio'], {
          env: { ...runtime.env, ...input.environment },
          stdio: ['pipe', 'pipe', 'pipe'],
        })
        expect(child.pid).not.toBe(process.pid)
        const frames: any[] = []
        createInterface({ input: child.stdout! }).on('line', line => frames.push(JSON.parse(line)))
        const send = (frame: unknown) => child!.stdin!.write(JSON.stringify(frame) + '\n')
        const read = async (id: string) => {
          await vi.waitFor(() => expect(frames.some(frame => frame.id === id)).toBe(true), { timeout: 15_000 })
          return frames.find(frame => frame.id === id)
        }
        const set = async (id: string, threadId: string, execution: string, revision: number) => {
          const reply = once(service!, 'message')
          service!.send!({ id, operation: 'set', threadId, settings: { execution, approval: 'never' }, revision })
          expect((await reply)[0]).toMatchObject({ id, result: { revision: revision + 1 } })
        }
        send({ id: 'init', method: 'initialize', params: { clientInfo: { name: 'synthetic', version: '1' } } })
        expect((await read('init')).error).toBeUndefined()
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
        await set('readonly', threadId, 'read-only', 0)
        const turn = async (id: string, sandboxPolicy: Record<string, unknown>) => {
          send({
            id,
            method: 'turn/start',
            params: {
              threadId,
              model: 'fixture-model',
              approvalPolicy: 'never',
              sandboxPolicy,
              input: [{ type: 'text', text: 'synthetic', text_elements: [] }],
            },
          })
          return await read(id)
        }
        expect((await turn('first', { type: 'dangerFullAccess' })).error).toBeUndefined()
        await vi.waitFor(() => expect(frames.filter(frame => frame.method === 'turn/completed')).toHaveLength(1), {
          timeout: 15_000,
        })
        await set('full', threadId, 'full-access', 1)
        expect((await turn('second', { type: 'readOnly', networkAccess: false })).error).toBeUndefined()
        await vi.waitFor(() => expect(frames.filter(frame => frame.method === 'turn/completed')).toHaveLength(2), {
          timeout: 15_000,
        })
        send({ id: 'thread-read', method: 'thread/read', params: { threadId, includeTurns: false } })
        const thread = await read('thread-read')
        const records = (await readFile(thread.result.thread.path, 'utf8')).trim().split('\n').map(line =>
          JSON.parse(line)
        )
        expect(records.filter(item => item.type === 'turn_context').map(item => item.payload.sandbox_policy.type))
          .toEqual(['read-only', 'danger-full-access'])
        expect(requests).toBe(2)
        await set('pending', threadId, 'read-only', 2)
        const stopping = once(service!, 'message')
        service!.send!({ id: 'owner-stop', operation: 'stop' })
        expect((await stopping)[0]).toMatchObject({ id: 'owner-stop', result: true })
        if (service!.exitCode === null) await once(service!, 'exit')
        expect((await turn('offline', { type: 'dangerFullAccess' })).error).toBeDefined()
        expect(requests).toBe(2)
        service = fork(path.resolve('tests/fixtures/owner-adapter-execution-service.ts'), [
          home,
          'production-owner-reconnected',
          'without-desktop-cdp',
        ], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
        expect((await once(service, 'message'))[0]).toEqual({ ready: true })
        const session = await input.reconnectOwner(AbortSignal.timeout(20_000))
        await session.input.onReady?.()
        expect(requests).toBe(2)
        expect((await turn('after-reconnect', { type: 'dangerFullAccess' })).error).toBeUndefined()
        await vi.waitFor(() => expect(frames.filter(frame => frame.method === 'turn/completed')).toHaveLength(3), {
          timeout: 15_000,
        })
        const after = (await readFile(thread.result.thread.path, 'utf8')).trim().split('\n').map(line =>
          JSON.parse(line)
        )
        expect(after.filter(item => item.type === 'turn_context').map(item => item.payload.sandbox_policy.type))
          .toEqual(['read-only', 'danger-full-access', 'read-only'])
        expect(requests).toBe(3)
        send({
          id: 'legacy-thread',
          method: 'thread/start',
          params: {
            cwd: root,
            model: 'fixture-model',
            modelProvider: 'fixture',
            sandbox: 'danger-full-access',
            approvalPolicy: 'never',
          },
        })
        const legacyStarted = await read('legacy-thread')
        expect(legacyStarted.error).toBeUndefined()
        const legacyThread = legacyStarted.result.thread.id as string
        send({
          id: 'legacy-first',
          method: 'turn/start',
          params: {
            threadId: legacyThread,
            model: 'fixture-model',
            input: [{ type: 'text', text: 'synthetic legacy initial', text_elements: [] }],
          },
        })
        expect((await read('legacy-first')).error).toBeUndefined()
        await vi.waitFor(() => expect(frames.filter(frame => frame.method === 'turn/completed')).toHaveLength(4), {
          timeout: 15_000,
        })
        const seeded = once(service!, 'message')
        service!.send!({ id: 'seed-legacy', operation: 'seed-legacy', threadId: legacyThread })
        expect((await seeded)[0]).toMatchObject({ id: 'seed-legacy', result: true })
        send({
          id: 'legacy-resume',
          method: 'thread/resume',
          params: {
            threadId: legacyThread,
            sandbox: 'read-only',
            approvalPolicy: 'on-request',
            config: { sandbox_mode: 'danger-full-access', approval_policy: 'never' },
          },
        })
        const resumed = await read('legacy-resume')
        expect(resumed.error).toBeUndefined()
        expect(resumed.result.approvalPolicy).toBe('never')
        send({
          id: 'legacy-turn',
          method: 'turn/start',
          params: {
            threadId: legacyThread,
            model: 'fixture-model',
            input: [{ type: 'text', text: 'synthetic legacy', text_elements: [] }],
          },
        })
        expect((await read('legacy-turn')).error).toBeUndefined()
        await vi.waitFor(() => expect(frames.filter(frame => frame.method === 'turn/completed')).toHaveLength(5), {
          timeout: 15_000,
        })
        send({ id: 'legacy-read', method: 'thread/read', params: { threadId: legacyThread, includeTurns: false } })
        const legacy = await read('legacy-read')
        const legacyRecords = (await readFile(legacy.result.thread.path, 'utf8')).trim().split('\n').map(line =>
          JSON.parse(line)
        )
        expect(legacyRecords.filter(item => item.type === 'turn_context').at(-1)?.payload).toMatchObject({
          sandbox_policy: { type: 'read-only' },
          approval_policy: 'on-request',
        })
        expect(requests).toBe(5)
      },
    }
    const prepared = await prepareCliCommand(['run', 'codex', '--executable', desktop], runtime)
    expect(prepared).toBeDefined()
    await runServiceAttachedClient(prepared!, runtime)
  } finally {
    ensure.mockRestore()
    child?.stdin?.end()
    if (child && child.exitCode === null) await once(child, 'exit')
    if (service?.connected) {
      const reply = once(service, 'message')
      service.send!({ id: 'stop', operation: 'stop' })
      await reply
    }
    if (service && service.exitCode === null) await once(service, 'exit')
    await new Promise<void>(resolve => model.close(() => resolve()))
    await rm(socketDirectory, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
}, 60_000)
