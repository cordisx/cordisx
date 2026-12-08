import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { harness } from './fixtures/native-intermediary-harness.js'
import { HeadlessSessionPolicyFence } from '../packages/cli/src/launcher/headless-session-policy-fence.js'

it.skipIf(!process.env.CORDISX_SESSION_NATIVE_TEST_EXECUTABLE)(
  'updates subsequent-turn permissions while a synthetic native turn remains active',
  async () => {
    const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-active-resume-'))
    let requests = 0, release: (() => void) | undefined
    const upstream = createServer(async (request, response) => {
      for await (const _ of request) { /* synthetic input only */ }
      requests++
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      const emit = (event: Record<string, unknown>) =>
        response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      emit({ type: 'response.created', response: { id: 'synthetic', status: 'in_progress', output: [] } })
      release = () => {
        emit({
          type: 'response.completed',
          response: {
            id: 'synthetic',
            object: 'response',
            status: 'completed',
            output: [],
            usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
          },
        })
        response.end()
      }
    })
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
    const address = upstream.address()
    if (!address || typeof address === 'string') throw new Error('fixture unavailable')
    let app: Awaited<ReturnType<typeof harness>> | undefined
    try {
      await writeFile(
        path.join(root, 'config.toml'),
        [
          'model_provider="fixture"',
          'model="fixture-model"',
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
      }, { executable: process.env.CORDISX_SESSION_NATIVE_TEST_EXECUTABLE!, args: ['app-server', '--stdio'] })
      app.server.bindUnmarkedProviderGuard(async () => true)
      app.send({
        id: 'init',
        method: 'initialize',
        params: { clientInfo: { name: 'synthetic', version: '1' }, capabilities: { experimentalApi: true } },
      })
      await vi.waitFor(async () => expect(JSON.parse(await app!.read()).id).toBe('init'), { timeout: 10_000 })
      app.send({ method: 'initialized' })
      const created = await app.server.nativeRequest('thread/start', {
        cwd: root,
        model: 'fixture-model',
        modelProvider: 'fixture',
        sandbox: 'danger-full-access',
        approvalPolicy: 'never',
      }) as any
      const threadId = created.thread.id as string
      const started = await app.server.nativeRequest('turn/start', {
        threadId,
        input: [{ type: 'text', text: 'synthetic', text_elements: [] }],
      }) as any
      await vi.waitFor(() => expect(release).toBeTypeOf('function'), { timeout: 10_000 })
      const before = await app.server.nativeRequest('thread/read', { threadId, includeTurns: true }) as any
      expect(before.thread.status.type).toBe('active')
      const fence = new HeadlessSessionPolicyFence(async id => {
        const result = await app!.server.nativeRequest('thread/read', { threadId: id, includeTurns: false }) as any
        return result.thread?.id === id && ['idle', 'active'].includes(result.thread.status?.type)
      })
      const settings = {
        threadId,
        permissions: ':read-only',
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
      }
      await fence.run('thread/settings/update', settings, async markSent => {
        markSent()
        return await app!.server.nativeRequest('thread/settings/update', settings)
      })
      let resume: any, error: unknown
      try {
        resume = await app.server.nativeRequest('thread/resume', { threadId })
      } catch (cause) {
        error = cause
      }
      const after = await app.server.nativeRequest('thread/read', { threadId, includeTurns: true }) as any
      expect(requests).toBe(1)
      expect(after.thread.status.type).toBe('active')
      expect(after.thread.turns.some((turn: any) => turn.id === started.turn.id)).toBe(true)
      expect(error).toBeUndefined()
      expect(resume?.thread?.id).toBe(threadId)
      expect(resume?.sandbox?.type).toBe('readOnly')
      expect(resume?.approvalPolicy).toBe('on-request')
      release?.()
      release = undefined
      await vi.waitFor(async () => {
        const finished = await app!.server.nativeRequest('thread/read', { threadId, includeTurns: true }) as any
        expect(finished.thread.status.type).toBe('idle')
        expect(finished.thread.turns.some((turn: any) => turn.id === started.turn.id && turn.status === 'completed'))
          .toBe(true)
      }, { timeout: 10_000 })
      const second = await app.server.nativeRequest('turn/start', {
        threadId,
        input: [{ type: 'text', text: 'second synthetic', text_elements: [] }],
      }) as any
      await vi.waitFor(() => expect(release).toBeTypeOf('function'), { timeout: 10_000 })
      const duringSecond = await app.server.nativeRequest('thread/resume', { threadId }) as any
      expect(duringSecond.sandbox?.type).toBe('readOnly')
      expect(duringSecond.approvalPolicy).toBe('on-request')
      const secondRead = await app.server.nativeRequest('thread/read', { threadId, includeTurns: true }) as any
      expect(secondRead.thread.status.type).toBe('active')
      expect(secondRead.thread.turns.some((turn: any) => turn.id === second.turn.id)).toBe(true)
      expect(requests).toBe(2)
      release?.()
      release = undefined
      await vi.waitFor(async () => {
        const finished = await app!.server.nativeRequest('thread/read', { threadId, includeTurns: true }) as any
        expect(finished.thread.status.type).toBe('idle')
        expect(finished.thread.turns.some((turn: any) => turn.id === second.turn.id && turn.status === 'completed'))
          .toBe(true)
      }, { timeout: 10_000 })
    } finally {
      release?.()
      await app?.close()
      upstream.closeAllConnections()
      await new Promise<void>(resolve => upstream.close(() => resolve()))
      if (!process.env.CORDISX_PRESERVED_TEST_ROOT) await rm(root, { recursive: true, force: true })
    }
  },
  60_000,
)
