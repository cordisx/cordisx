import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { startLocalCodexAppServer } from '../packages/cli/src/providers/codex-app-server.js'
import { ChatExecutionPreferences } from '../packages/cli/src/launcher/chat-execution-preferences.js'
import { CodexChatConfiguration } from '../packages/cli/src/launcher/codex-chat-configuration.js'
import { HeadlessProjectCatalog } from '../packages/cli/src/launcher/headless-project-catalog.js'
import { prepareChannelCodexSession } from '../packages/cli/src/launcher/agent-bridge-channel-prepare.js'
import type { NativeBridgeMethod } from '../packages/cli/src/launcher/native-submission-control-server.js'

it.skipIf(!process.env.CORDISX_REAL_EMPTY_CODEX)(
  'revalidates real Codex full access from a local fixture rollout after restarting the native server',
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cx-empty-codex-'))
    const project = path.join(root, 'project'), codexHome = path.join(root, 'codex-home')
    await mkdir(path.join(project, '.git'), { recursive: true })
    await mkdir(codexHome)
    let receivedAuthorization: string | undefined
    const fakeModel = createServer((request, response) => {
      receivedAuthorization = request.headers.authorization
      const item = {
        id: 'fixture-message',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'fixture complete', annotations: [] }],
      }
      const events = [
        { type: 'response.created', response: { id: 'fixture-response', status: 'in_progress', output: [] } },
        { type: 'response.output_item.done', output_index: 0, item },
        {
          type: 'response.completed',
          response: {
            id: 'fixture-response',
            object: 'response',
            status: 'completed',
            output: [item],
            usage: {
              input_tokens: 1,
              output_tokens: 1,
              total_tokens: 2,
              input_tokens_details: { cached_tokens: 0 },
              output_tokens_details: { reasoning_tokens: 0 },
            },
          },
        },
      ]
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const event of events) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      response.end()
    })
    await new Promise<void>(resolve => fakeModel.listen(0, '127.0.0.1', resolve))
    const address = fakeModel.address()
    if (!address || typeof address === 'string') throw new Error('FIXTURE_ADDRESS_UNAVAILABLE')
    await writeFile(
      path.join(codexHome, 'config.toml'),
      [
        'model_provider = "fixture"',
        'model = "fixture-model"',
        '[model_providers.fixture]',
        'name = "Fixture"',
        `base_url = "http://127.0.0.1:${address.port}/v1"`,
        'wire_api = "responses"',
        'request_max_retries = 0',
        'stream_max_retries = 0',
        'requires_openai_auth = false',
      ].join('\n'),
    )
    const configPath = path.join(root, 'config.json')
    await ensureHomeConfig(configPath)
    const preferences = await ChatExecutionPreferences.open({
      file: path.join(root, 'execution.json'),
      configPath,
      appId: 'codex',
      profileId: 'default',
    })
    const projects = await HeadlessProjectCatalog.open(root)
    const projectId = (await projects.projects())[0]!.projectId
    const startServer = async () =>
      await startLocalCodexAppServer({
        id: 'fixture',
        kind: 'local-codex',
        displayName: 'Fixture',
        sourceProviderId: 'codex',
        codexExecutable: process.env.CORDISX_REAL_EMPTY_CODEX!,
        codexHome,
        enabled: true,
        timeoutMs: 15_000,
      }, {
        environment: {
          PATH: process.env.PATH,
          HOME: root,
          TMPDIR: process.env.TMPDIR,
          NO_PROXY: '127.0.0.1,localhost',
        },
        experimentalApi: true,
      })
    let server = await startServer()
    const methods: string[] = []
    const raw = async (method: NativeBridgeMethod, params: Record<string, unknown>) => {
      methods.push(method)
      return await server.request(method, params)
    }
    const configuration = await CodexChatConfiguration.open({
      preferences,
      file: path.join(root, 'configuration.json'),
      headlessProjects: projects,
      request: raw,
    })
    try {
      const authority = {
        catalog: async () => [{ providerId: 'fixture', models: [{ id: 'fixture-model' }] }],
        prepareProject: (id: string, readOnly?: boolean) => configuration.prepareProject(id, readOnly),
        bindCreatedProject: (thread: string, id: string, guard?: () => Promise<boolean>, full?: true) =>
          configuration.bindCreatedProject(thread, id, guard, full),
        nativeRequest: async (method: NativeBridgeMethod, params: Record<string, unknown>) => {
          const capture = await preferences.prepare(method, params)
          const result = await raw(method, capture.params)
          if (capture.captureId) await preferences.complete(capture.captureId, true, result)
          return result
        },
      }
      const result = await prepareChannelCodexSession({
        authority: authority as never,
        request: {
          operationId: 'channel:switch:fixture',
          providerId: 'fixture',
          model: 'fixture-model',
          projectId,
          execution: { execution: 'full-access', approval: 'never', networkAccess: true },
          fullAccessProject: true,
        },
        allowed: async () => true,
        current: () => true,
        keyAvailable: async () => true,
      })
      expect(result).toMatchObject({ state: 'prepared' })
      if (result.state !== 'prepared') throw new Error('TARGET_NOT_PREPARED')
      expect(await configuration.call('project', { sessionId: result.sessionId })).toMatchObject({
        status: 'ok',
        application: 'applied',
        effective: { projectId },
      })
      const next = await preferences.prepare('turn/start', { threadId: result.sessionId })
      expect(next.params.sandboxPolicy).toEqual({ type: 'dangerFullAccess' })
      let resolveCompleted!: () => void
      const completed = new Promise<void>(resolve => {
        resolveCompleted = resolve
      })
      const unsubscribe = server.subscribeNotifications!((method, params) => {
        const event = params as { threadId?: string }
        if (method === 'turn/completed' && event.threadId === result.sessionId) resolveCompleted()
      })
      try {
        await raw('turn/start', {
          ...next.params,
          input: [{ type: 'text', text: 'local fixture test' }],
        })
        if (next.captureId) await preferences.abandon(next.captureId)
        await Promise.race([
          completed,
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('FIXTURE_TURN_TIMEOUT')), 10000)),
        ])
      } finally {
        unsubscribe()
      }
      expect(receivedAuthorization).toBeUndefined()
      await configuration.close()
      await server.close()
      server = await startServer()
      const reopened = await CodexChatConfiguration.open({
        preferences,
        file: path.join(root, 'configuration.json'),
        headlessProjects: projects,
        request: raw,
      })
      try {
        const restored = await preferences.prepare('turn/start', { threadId: result.sessionId })
        expect(restored.params.sandboxPolicy).toEqual({ type: 'dangerFullAccess' })
        if (restored.captureId) await preferences.abandon(restored.captureId)
      } finally {
        await reopened.close()
      }
      expect(methods).toContain('thread/resume')
      expect(methods).not.toContain('thread/settings/update')
    } finally {
      await configuration.close()
      await preferences.close()
      await server.close()
      await new Promise<void>((resolve, reject) => fakeModel.close(error => error ? reject(error) : resolve()))
      await rm(root, { recursive: true, force: true })
    }
  },
  30_000,
)
