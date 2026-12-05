import { createServer, type ServerResponse } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { expect, it, vi } from 'vitest'
import { startHeadlessCodexBackend } from '../packages/cli/src/launcher/headless-codex-backend.js'
import { SessionTurnControl } from '../packages/cli/src/launcher/session-turn-control.js'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { processStartIdentity } from '../packages/cli/src/cli/supervisor-state.js'
import { startPluginManagementRpcServer } from '../packages/cli/src/launcher/management-rpc.js'
import { createNativeAgentModelsHandler } from '../packages/cli/src/launcher/native-agent-models.js'
import { SessionNativeOperations } from '../packages/cli/src/launcher/session-native-operations.js'
import { SessionEventLog } from '../packages/cli/src/launcher/session-event-log.js'
import type { PluginManagementService } from '../packages/cli/src/management/service.js'

const executable = process.env.CORDISX_SESSION_TURN_NATIVE_TEST_EXECUTABLE

it.skipIf(!executable)('steers and interrupts exact turns through a real isolated Codex app-server', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-session-turn-native-'))
  const codexHome = path.join(root, 'native')
  const bodies: string[] = []
  const held: ServerResponse[] = []
  let holdNext = false
  const emit = (response: ServerResponse, event: { type: string; [key: string]: unknown }) => {
    response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  }
  const finish = (response: ServerResponse, number: number, item: unknown) => {
    emit(response, { type: 'response.output_item.done', output_index: 0, item })
    emit(response, {
      type: 'response.completed',
      response: {
        id: `response-${number}`,
        object: 'response',
        status: 'completed',
        output: [item],
        usage: {
          input_tokens: 10,
          output_tokens: 2,
          total_tokens: 12,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
      },
    })
    response.end()
  }
  const model = createServer(async (request, response) => {
    if (request.method !== 'POST') {
      response.end('{"data":[{"id":"fixture-model"}]}')
      return
    }
    let body = ''
    for await (const chunk of request) body += chunk
    bodies.push(body)
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    emit(response, {
      type: 'response.created',
      response: { id: `response-${bodies.length}`, status: 'in_progress', output: [] },
    })
    if (bodies.length === 1 || holdNext) {
      holdNext = false
      held.push(response)
      return
    }
    finish(response, bodies.length, {
      id: `message-${bodies.length}`,
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'SYNTHETIC_FINAL', annotations: [] }],
    })
  })
  let backend: Awaited<ReturnType<typeof startHeadlessCodexBackend>> | undefined
  let management: Awaited<ReturnType<typeof startPluginManagementRpcServer>> | undefined
  let events: SessionEventLog | undefined
  try {
    await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve))
    const address = model.address()
    if (!address || typeof address === 'string') throw new Error('MOCK_ADDRESS_UNAVAILABLE')
    await mkdir(codexHome)
    await writeFile(
      path.join(codexHome, 'config.toml'),
      `model_provider="fixture"\nmodel="fixture-model"\napproval_policy="never"\nsandbox_mode="read-only"\n[model_providers.fixture]\nname="fixture"\nbase_url="http://127.0.0.1:${address.port}/v1"\nenv_key="FIXTURE_KEY"\nwire_api="responses"\n`,
      { mode: 0o600 },
    )
    backend = await startHeadlessCodexBackend({
      codexExecutable: executable!,
      codexHome,
      home: root,
      environment: {
        PATH: process.env.PATH,
        HOME: root,
        TMPDIR: process.env.TMPDIR,
        FIXTURE_KEY: 'synthetic',
        NO_PROXY: '127.0.0.1,localhost',
        HTTP_PROXY: 'http://127.0.0.1:9',
        HTTPS_PROXY: 'http://127.0.0.1:9',
        CORDISX_HEADLESS_PROVIDER_ID: 'fixture',
        CORDISX_HEADLESS_MODEL_ID: 'fixture-model',
      },
      onRequest: () => ({ decision: 'decline' }),
    })
    const created = await backend.nativeRequest('thread/start', {
      cwd: root,
      modelProvider: 'fixture',
      model: 'fixture-model',
      approvalPolicy: 'never',
      sandbox: 'read-only',
    }) as { thread: { id: string } }
    const sessionId = created.thread.id
    const first = await backend.nativeRequest('turn/start', {
      threadId: sessionId,
      input: [{ type: 'text', text: 'Begin synthetic work.', text_elements: [] }],
    }) as { turn: { id: string } }
    await vi.waitFor(() => expect(held).toHaveLength(1), { timeout: 20_000 })
    const control = new SessionTurnControl(backend, async () => {}, 20)
    const target = { runtime: 'codex', sessionId }
    expect(await control.status(target)).toMatchObject({ status: 'active', turnId: first.turn.id })
    const cordisHome = path.join(root, 'cordisx')
    await ensureHomeConfig(path.join(cordisHome, 'config.json'))
    events = new SessionEventLog({ subscribeSessionEvents: () => () => {}, respondSessionRequest: async () => ({}) })
    const controller = { prepareThreadResume: async () => ({}), completeThreadResume: async () => {} }
    const suite = new SessionNativeOperations(backend, controller as never, async () => [], events)
    const handler = createNativeAgentModelsHandler({
      sessionTools: suite,
      controller: controller as never,
      catalog: async () => [],
      switchThread: async () => {},
      reserve: () => true,
      commit: () => {},
      release: () => {},
      sessionTurnGuard: async () => undefined,
    })
    management = await startPluginManagementRpcServer({
      homeDir: cordisHome,
      appId: 'codex',
      profileId: 'default',
      configPath: path.join(cordisHome, 'config.json'),
      generation: 'synthetic',
      processStartedAt: (await processStartIdentity(process.pid))!,
      service: {} as PluginManagementService,
      codex: handler,
    })
    const cli = async (args: string[]) => {
      const result = await promisify(execFile)(process.execPath, [
        '--import',
        'tsx',
        path.resolve('packages/cli/src/cli.ts'),
        'codex',
        ...args,
      ], { env: { ...process.env, CORDISX_HOME: cordisHome, CODEX_THREAD_ID: 'synthetic-source' } })
      return JSON.parse(result.stdout)
    }
    expect(await cli(['chats', 'turn-status', '--session', sessionId]))
      .toMatchObject({ status: 'active', turnId: first.turn.id })
    const steerArgs = [
      'chats',
      'steer',
      '--session',
      sessionId,
      '--turn',
      first.turn.id,
      '--operation',
      'synthetic-steer',
      '--message',
      'SYNTHETIC_ADJUSTMENT',
    ]
    expect(await cli(steerArgs)).toMatchObject({ status: 'accepted', origin: 'agent-delegated' })
    expect(await cli(steerArgs)).toMatchObject({ status: 'accepted', repeated: true })
    finish(held[0]!, 1, {
      type: 'function_call',
      id: 'call-item',
      call_id: 'synthetic-read',
      name: 'exec_command',
      arguments: '{"cmd":"pwd","yield_time_ms":1000}',
      status: 'completed',
    })
    await vi.waitFor(() => {
      expect(bodies.length).toBeGreaterThan(1)
      expect(bodies.at(-1)).toContain('SYNTHETIC_ADJUSTMENT')
      expect(bodies.at(-1)).toContain('agent-delegated')
      const request = JSON.parse(bodies.at(-1)!) as { input: Array<Record<string, unknown>> }
      expect(request.input.some(item => item.role === 'user' && JSON.stringify(item).includes('SYNTHETIC_ADJUSTMENT')))
        .toBe(true)
    }, { timeout: 20_000 })
    await vi.waitFor(async () => expect(await control.status(target)).toMatchObject({ status: 'idle' }), {
      timeout: 20_000,
    })
    await expect(
      cli([
        'chats',
        'steer',
        '--session',
        sessionId,
        '--turn',
        first.turn.id,
        '--operation',
        'finished-turn',
        '--message',
        'must not send',
      ]),
    ).rejects.toMatchObject({
      stdout: expect.stringContaining('session-state-changed'),
    })
    await expect(cli(['chats', 'turn-status', '--session', 'synthetic-missing-session'])).rejects.toMatchObject({
      stdout: expect.stringContaining('unavailable'),
    })
    holdNext = true
    const second = await backend.nativeRequest('turn/start', {
      threadId: sessionId,
      input: [{ type: 'text', text: 'Begin the next synthetic turn.', text_elements: [] }],
    }) as { turn: { id: string } }
    await vi.waitFor(() => expect(held).toHaveLength(2), { timeout: 20_000 })
    await expect(cli([
      'chats',
      'steer',
      '--session',
      sessionId,
      '--turn',
      first.turn.id,
      '--operation',
      'changed-turn',
      '--message',
      'must not send',
    ])).rejects.toMatchObject({ stdout: expect.stringContaining('session-state-changed') })
    expect(
      await control.control(
        {
          ...target,
          turnId: second.turn.id,
          action: 'interrupt',
          operationId: 'synthetic-interrupt',
        },
        'synthetic-source',
        async () => true,
      ),
    ).toMatchObject({ status: 'interrupted', turnId: second.turn.id })
    expect(await control.status({ ...target, turnId: second.turn.id }))
      .toMatchObject({ status: 'observed', turnStatus: 'interrupted' })
  } finally {
    for (const response of held) response.destroy()
    await management?.close()
    events?.close()
    await backend?.close()
    model.closeAllConnections()
    await new Promise<void>(resolve => model.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
}, 90_000)
