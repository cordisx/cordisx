import { type ChildProcess, fork } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { OwnerAdapterClient } from '../packages/cli/src/cli/owner-adapter-client.js'
import { createAttachedExecutionControl } from '../packages/cli/src/cli/attached-execution-control.js'
import { harness } from './fixtures/native-intermediary-harness.js'

const executable = process.env.CORDISX_SESSION_NATIVE_TEST_EXECUTABLE

it.skipIf(!executable)('uses a newer owner policy in a native bridge call at the actual write', async () => {
  const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-bridge-owner-'))
  const short = await mkdtemp('/tmp/cx-bridge-owner-')
  const home = path.join(short, 'home')
  await symlink(root, home)
  await ensureHomeConfig(path.join(root, 'config.json'))
  let requests = 0
  const model = createServer(async (request, response) => {
    for await (const _chunk of request) { /* synthetic input only */ }
    requests++
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    for (
      const value of [
        { type: 'response.created', response: { id: 'synthetic', status: 'in_progress', output: [] } },
        {
          type: 'response.completed',
          response: {
            id: 'synthetic',
            object: 'response',
            status: 'completed',
            output: [],
            usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
          },
        },
      ]
    ) response.write(`event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`)
    response.end()
  })
  await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve))
  const address = model.address()
  if (!address || typeof address === 'string') throw new Error('Synthetic service unavailable')
  let service: ChildProcess | undefined, owner: OwnerAdapterClient | undefined
  let app: Awaited<ReturnType<typeof harness>> | undefined
  try {
    const codexHome = path.join(root, 'codex')
    await mkdir(codexHome)
    const trace = path.join(root, 'resume-wire.jsonl'), proxy = path.join(root, 'codex-proxy.mjs')
    await writeFile(
      proxy,
      `#!${process.execPath}\n` + [
        "import { spawn } from 'node:child_process'",
        "import { appendFileSync } from 'node:fs'",
        "import { createInterface } from 'node:readline'",
        `const child = spawn(${JSON.stringify(executable)}, process.argv.slice(2), {stdio:['pipe','pipe','inherit']})`,
        'child.stdout.pipe(process.stdout)',
        "createInterface({input:process.stdin}).on('line',line => {",
        "try { const frame=JSON.parse(line); if(frame.method==='thread/resume')",
        `appendFileSync(${
          JSON.stringify(trace)
        },JSON.stringify({id:frame.id,sandbox:frame.params?.sandbox,approval:frame.params?.approvalPolicy})+'\\n')`,
        "} catch {} child.stdin.write(line+'\\n') }).on('close',()=>child.stdin.end())",
        "process.on('SIGTERM',()=>child.kill('SIGTERM'))",
        "child.on('close',code=>process.exit(code??1))",
      ].join('\n'),
      { mode: 0o700 },
    )
    await chmod(proxy, 0o700)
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
    service = fork(path.resolve('tests/fixtures/owner-adapter-execution-service.ts'), [home, 'bridge-race'], {
      execArgv: ['--import', 'tsx'],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    })
    expect((await once(service, 'message'))[0]).toEqual({ ready: true })
    owner = await OwnerAdapterClient.connect({ homeDir: home, appId: 'codex', profileId: 'default', onLost() {} })
    expect(await owner.admit(async command => ({ ok: true, value: command.payload }))).toBe(true)
    const control = createAttachedExecutionControl({ homeDir: root, profileId: 'default', owner: () => owner })
    app = await harness(undefined, undefined, undefined, {
      HOME: root,
      CODEX_HOME: codexHome,
      FIXTURE_KEY: 'synthetic',
      NO_PROXY: '127.0.0.1,localhost',
    }, { executable: proxy, args: ['app-server', '--stdio'] })
    let racing: 'turn/start' | 'thread/resume' | undefined
    app.server.bindRemoteChatExecution(async value => {
      const result = await control(value)
      if (racing && value.type === 'execution-prepare' && value.method === racing) {
        const resume = racing === 'thread/resume'
        racing = undefined
        const reply = once(service!, 'message')
        service!.send!({
          id: 'new-choice',
          operation: 'set',
          threadId: (value.params as any).threadId,
          settings: resume
            ? { execution: 'full-access', approval: 'never' }
            : { execution: 'read-only', approval: 'on-request' },
          revision: resume ? 3 : 1,
        })
        expect((await reply)[0]).toMatchObject({ id: 'new-choice', result: { revision: resume ? 4 : 2 } })
      }
      return result
    })
    app.send({ id: 'initialize', method: 'initialize', params: { clientInfo: { name: 'synthetic', version: '1' } } })
    await vi.waitFor(async () => expect(JSON.parse(await app!.read()).id).toBe('initialize'), { timeout: 10_000 })
    app.send({ method: 'initialized' })
    const created = await app.server.nativeRequest('thread/start', {
      cwd: root,
      model: 'fixture-model',
      modelProvider: 'fixture',
      sandbox: 'danger-full-access',
      approvalPolicy: 'never',
    }) as any
    const threadId = created.thread.id as string
    const initial = once(service, 'message')
    service.send!({
      id: 'old-choice',
      operation: 'set',
      threadId,
      settings: { execution: 'full-access', approval: 'never' },
      revision: 0,
    })
    expect((await initial)[0]).toMatchObject({ id: 'old-choice', result: { revision: 1 } })
    racing = 'turn/start'
    const result = await app.server.nativeRequest('turn/start', {
      threadId,
      model: 'fixture-model',
      input: [{ type: 'text', text: 'synthetic', text_elements: [] }],
    }) as any
    expect(result.turn.id).toBeTypeOf('string')
    await vi.waitFor(() => expect(requests).toBe(1), { timeout: 10_000 })
    const thread = await app.server.nativeRequest('thread/read', { threadId, includeTurns: false }) as any
    await vi.waitFor(async () => {
      const records = (await readFile(thread.thread.path, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
      expect(records.find(item => item.type === 'turn_context')?.payload).toMatchObject({
        sandbox_policy: { type: 'read-only' },
        approval_policy: 'on-request',
      })
    }, { timeout: 10_000 })
    await vi.waitFor(async () => {
      const current = await app!.server.nativeRequest('thread/read', { threadId, includeTurns: false }) as any
      expect(current.thread.status.type).toBe('idle')
    }, { timeout: 10_000 })
    const saved = once(service, 'message')
    service.send!({
      id: 'before-resume',
      operation: 'set',
      threadId,
      settings: { execution: 'read-only', approval: 'on-request' },
      revision: 2,
    })
    expect((await saved)[0]).toMatchObject({ id: 'before-resume', result: { revision: 3 } })
    racing = 'thread/resume'
    const resumed = await app.server.nativeRequest('thread/resume', { threadId }) as any
    expect(resumed.thread.id).toBe(threadId)
    const wire = (await readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    expect(wire.at(-1)).toMatchObject({ sandbox: 'danger-full-access', approval: 'never' })
    expect(requests).toBe(1)
  } finally {
    await app?.close()
    await owner?.close()
    if (service?.connected) {
      const reply = once(service, 'message')
      service.send!({ id: 'stop', operation: 'stop' })
      await reply
    }
    if (service && service.exitCode === null) await once(service, 'exit')
    model.closeAllConnections()
    await new Promise<void>(resolve => model.close(() => resolve()))
    await rm(short, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
}, 60_000)
