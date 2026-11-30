import { execFile, spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { expect, it, vi } from 'vitest'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ChannelNativeSessions } from '../packages/cli/src/launcher/channel-native-sessions.js'
import { fixture, message, settle } from './helpers/channel-conversation-fixture.js'

const proxyExecutable = process.env.CORDISX_TEST_CLIPROXY
const enabled = !!proxyExecutable && !!process.env.CORDISX_REAL_AGY_TEST

it.skipIf(!enabled).each(['agy', 'claude-code'] as const)(
  'runs %s through CLIProxyAPI and a Responses gateway with a real-model reply',
  async runtime => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cx-cliproxy-real-'))
    const bin = path.join(root, 'bin'), proxyHome = path.join(root, 'proxy')
    await Promise.all([mkdir(bin), mkdir(proxyHome)])
    if (runtime === 'agy' && process.env.CORDISX_TEST_AGY_EXECUTABLE) {
      await symlink(process.env.CORDISX_TEST_AGY_EXECUTABLE, path.join(bin, 'agy'))
    }
    const modelId = 'fm-test::instance/sample-user/account/gpt-synthetic'
    const userText = 'SYNTHETIC_PROXY_CHECK: Reply only with SYNTHETIC_PROXY_CHECK. Do not call tools.'
    let realText = '', requests = 0
    const observed: { path?: string; authorized: boolean; modelMatches: boolean; hasMarker: boolean }[] = []
    const upstream = createServer((request, response) => {
      void (async () => {
        let body = ''
        for await (const chunk of request) body += String(chunk)
        const parsed = JSON.parse(body)
        observed.push({
          path: request.url,
          authorized: request.headers.authorization === 'Bearer synthetic-upstream',
          modelMatches: parsed.model === modelId,
          hasMarker: body.includes(userText),
        })
        if (
          request.url !== '/v1/responses' || request.headers.authorization !== 'Bearer synthetic-upstream'
          || parsed.model !== modelId || !body.includes(userText)
        ) {
          return void response.writeHead(400).end()
        }
        requests++
        const result = await promisify(execFile)('agy', [
          '--model',
          'gemini-4-hydrogen-low',
          '--print',
          userText,
          '--print-timeout',
          '45s',
          '--settings',
          '{"toolPermission":"strict"}',
          '--disable-slash-commands',
        ], { cwd: root, timeout: 55_000, maxBuffer: 8192 })
        realText = result.stdout.trim().slice(0, 512)
        if (!realText.includes('SYNTHETIC_PROXY_CHECK')) throw new Error('REAL_MODEL_NO_MATCHING_REPLY')
        const item = {
          id: 'msg-1',
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: realText, annotations: [] }],
        }
        const events = [
          { type: 'response.created', response: { id: 'response-1', status: 'in_progress', output: [] } },
          {
            type: 'response.output_item.added',
            output_index: 0,
            item: { ...item, status: 'in_progress', content: [] },
          },
          {
            type: 'response.content_part.added',
            output_index: 0,
            content_index: 0,
            item_id: 'msg-1',
            part: { type: 'output_text', text: '', annotations: [] },
          },
          { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg-1', delta: realText },
          { type: 'response.output_text.done', output_index: 0, content_index: 0, item_id: 'msg-1', text: realText },
          {
            type: 'response.content_part.done',
            output_index: 0,
            content_index: 0,
            item_id: 'msg-1',
            part: item.content[0],
          },
          { type: 'response.output_item.done', output_index: 0, item },
          {
            type: 'response.completed',
            response: {
              id: 'response-1',
              object: 'response',
              model: modelId,
              status: 'completed',
              output: [item],
              usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
            },
          },
        ]
        response.writeHead(200, { 'content-type': 'text/event-stream' })
          .end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
      })().catch(() => response.writeHead(502).end())
    })
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
    const upstreamAddress = upstream.address()
    if (!upstreamAddress || typeof upstreamAddress === 'string') throw new Error('UPSTREAM_UNAVAILABLE')
    const reservation = createServer()
    await new Promise<void>(resolve => reservation.listen(0, '127.0.0.1', resolve))
    const reservedAddress = reservation.address()
    if (!reservedAddress || typeof reservedAddress === 'string') throw new Error('PORT_UNAVAILABLE')
    const port = reservedAddress.port
    await new Promise<void>(resolve => reservation.close(() => resolve()))
    const proxyConfig = {
      'config-version': 8,
      server: { host: '127.0.0.1', port, discovery: { enabled: false }, 'kv-store': { disabled: true } },
      management: { 'secret-key': '', 'disable-control-panel': true },
      access: { 'api-keys': ['synthetic-client'] },
      oauth: { 'auth-dir': path.join(proxyHome, 'auth') },
      'api-keys': {
        codex: [{
          name: 'fixture',
          'base-url': `http://127.0.0.1:${upstreamAddress.port}/v1`,
          models: [{ name: modelId, alias: modelId }],
          keys: [{ 'api-key': 'synthetic-upstream' }],
        }],
      },
    }
    const proxyConfigPath = path.join(proxyHome, 'config.json')
    await writeFile(proxyConfigPath, JSON.stringify(proxyConfig), { mode: 0o600 })
    const proxy = spawn(proxyExecutable!, ['-local-model', '-config', proxyConfigPath], {
      cwd: proxyHome,
      env: { HOME: proxyHome, PATH: process.env.PATH },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let proxyLogs = ''
    proxy.stdout.on('data', chunk => {
      proxyLogs = (proxyLogs + String(chunk)).slice(-8000)
    })
    proxy.stderr.on('data', chunk => {
      proxyLogs = (proxyLogs + String(chunk)).slice(-8000)
    })
    const f = await fixture(undefined, false)
    let native: ChannelNativeSessions | undefined
    try {
      await vi.waitFor(async () => {
        expect(proxy.exitCode).toBeNull()
        const response = await fetch(`http://127.0.0.1:${port}/v1/models`, {
          headers: { authorization: 'Bearer synthetic-client' },
          signal: AbortSignal.timeout(1000),
        })
        expect(response.ok).toBe(true)
      }, { timeout: 10_000, interval: 100 })
      const config = {
        ...createDefaultHomeConfig(),
        providers: [{
          id: 'fixture',
          kind: 'model-service' as const,
          displayName: 'Fixture',
          baseUrl: `http://127.0.0.1:${port}${runtime === 'agy' ? '/v1beta' : ''}`,
          apiKeyEnv: 'KEY',
          protocols: [runtime === 'agy' ? 'google-generative-ai' as const : 'anthropic-messages' as const],
          models: runtime === 'agy' ? { agy: [modelId] } : { claude: [modelId] },
        }],
        environmentVariables: [{ name: 'KEY', value: 'synthetic-client', enabled: true }],
      }
      native = new ChannelNativeSessions({
        bridge: () => undefined,
        nativeRequest: vi.fn() as never,
        cwd: root,
        execution: { defaults: async () => ({ settings: {} }) } as never,
        configuration: { validateProject: async () => {}, prepareProject: async () => ({ cwd: root }) } as never,
        external: {
          config: async () => config,
          env: { HOME: root, PATH: `${bin}:${process.env.PATH}`, NO_PROXY: '127.0.0.1,localhost' },
          ...(runtime === 'agy' ? { agyAppDataDir: `cordisx-proxy-test-${process.pid}` } : {}),
        },
      })
      ;(f.consumer as unknown as { input: { native: () => unknown } }).input.native = () => native
      f.consumer.setNativeExtras(() => native)
      await f.consumer.policySet({ enabled: true, autoCreate: true, autoReply: true }, 0)
      await f.consumer.taskSettings.call('task-config-set', {
        config: {
          externalRuntimePermissions: 'runtime-managed',
          defaults: { runtime, providerId: 'fixture', model: modelId, projectId: 'synthetic-project' },
        },
        expectedRevision: 0,
      })
      await f.consumer.receive('proxy-real', message('proxy-real', userText))
      await vi.waitFor(async () => {
        await settle(f.consumer)
        const job = f.consumer.status().jobs[0]
        expect(['completed', 'failed', 'reconciliation-required']).toContain(job?.state)
      }, { timeout: 90_000, interval: 500 })
      const job = f.consumer.status().jobs[0]
      expect(job, JSON.stringify({ job, observed, requests, proxyLogs })).toMatchObject({ state: 'completed' })
      expect(requests).toBeGreaterThan(0)
      expect(JSON.stringify(f.runtime.notifyOnce.mock.calls)).toContain(JSON.stringify(realText).slice(1, -1))
    } finally {
      await native?.close()
      proxy.kill('SIGTERM')
      if (proxy.exitCode === null) await new Promise<void>(resolve => proxy.once('exit', () => resolve()))
      upstream.closeAllConnections()
      await new Promise<void>(resolve => upstream.close(() => resolve()))
      await rm(root, { recursive: true, force: true })
    }
  },
  120_000,
)
