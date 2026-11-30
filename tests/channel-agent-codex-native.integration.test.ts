import { createServer, type ServerResponse } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { createHeadlessNativeAuthority } from '../packages/cli/src/launcher/headless-native-authority.js'
import { startHeadlessCodexBackend } from '../packages/cli/src/launcher/headless-codex-backend.js'
import { HeadlessProjectCatalog } from '../packages/cli/src/launcher/headless-project-catalog.js'
import { CodexChatConfiguration } from '../packages/cli/src/launcher/codex-chat-configuration.js'
import { HeadlessSessionEvents } from '../packages/cli/src/launcher/headless-session-events.js'
import { SessionNativeOperations } from '../packages/cli/src/launcher/session-native-operations.js'
import { ChannelAgentCodexStore } from '../packages/cli/src/launcher/channel-agent-codex-store.js'
import { ChannelAgentCodexSessions } from '../packages/cli/src/launcher/channel-agent-codex-sessions.js'

const executable = process.env.CORDISX_SESSION_NATIVE_TEST_EXECUTABLE

it.skipIf(!executable).each(['headless', 'desktop'] as const)(
  'creates and controls a project-bound Codex session with the real app-server and %s project authority',
  async mode => {
    const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-agent-native-real-'))
    const workspace = path.join(root, 'workspace'),
      project = path.join(workspace, 'repo'),
      mailbox = path.join(root, 'transport')
    const codexHome = path.join(root, 'codex'),
      home = path.join(root, 'cordisx'),
      configPath = path.join(home, 'config.json')
    const bodies: string[] = [], held: ServerResponse[] = []
    const nativeErrors: string[] = []
    const events = new HeadlessSessionEvents()
    const emit = (response: ServerResponse, value: Record<string, unknown>) => {
      response.write(`event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`)
    }
    const model = createServer(async (request, response) => {
      if (request.method !== 'POST') return void response.end('{"data":[{"id":"fixture-model"}]}')
      let body = ''
      for await (const chunk of request) body += chunk
      bodies.push(body)
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      emit(response, {
        type: 'response.created',
        response: { id: `response-${bodies.length}`, status: 'in_progress', output: [] },
      })
      if (bodies.length === 1 || body.includes('CHILD_HELD_PROMPT')) {
        held.push(response)
        return
      }
      const item = {
        id: 'child-answer',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'CHILD_SYNTHETIC_FINAL', annotations: [] }],
      }
      emit(response, { type: 'response.output_item.done', output_index: 0, item })
      emit(response, {
        type: 'response.completed',
        response: {
          id: `response-${bodies.length}`,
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
    })
    let authority: Awaited<ReturnType<typeof createHeadlessNativeAuthority>> | undefined
    let backend: Awaited<ReturnType<typeof startHeadlessCodexBackend>> | undefined
    let configuration: CodexChatConfiguration | undefined
    try {
      await mkdir(path.join(project, '.git'), { recursive: true })
      await mkdir(codexHome)
      await mkdir(home, { mode: 0o700 })
      await mkdir(mailbox)
      await ensureHomeConfig(configPath)
      await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve))
      const address = model.address()
      if (!address || typeof address === 'string') throw new Error('MOCK_ADDRESS_UNAVAILABLE')
      await writeFile(
        path.join(codexHome, 'config.toml'),
        `model_provider="fixture"\nmodel="fixture-model"\napproval_policy="never"\nsandbox_mode="danger-full-access"\n[model_providers.fixture]\nname="fixture"\nbase_url="http://127.0.0.1:${address.port}/v1"\nenv_key="FIXTURE_KEY"\nwire_api="responses"\n`,
        { mode: 0o600 },
      )
      authority = await createHeadlessNativeAuthority({
        homeDir: home,
        configPath,
        appId: 'codex',
        profileId: 'default',
        report: () => {},
      })
      const native = authority.authority
      backend = await startHeadlessCodexBackend({
        codexExecutable: executable!,
        codexHome,
        home: root,
        environment: {
          PATH: process.env.PATH,
          HOME: root,
          FIXTURE_KEY: 'synthetic',
          NO_PROXY: '127.0.0.1,localhost',
          HTTP_PROXY: 'http://127.0.0.1:9',
          HTTPS_PROXY: 'http://127.0.0.1:9',
          CORDISX_HEADLESS_PROVIDER_ID: 'fixture',
          CORDISX_HEADLESS_MODEL_ID: 'fixture-model',
        },
        onRequest: (method, params, id) => native.request(method, params, id),
        onNotification: (method, params) => {
          native.notification?.(method, params)
          events.notification(method, params)
        },
        nativeRequest: (method, params, next) => native.nativeRequest!(method, params, next),
      })
      authority.setReader(backend.nativeRequest)
      const projects = await HeadlessProjectCatalog.open(workspace)
      const listed = await projects.projects()
      const projectId = mode === 'headless' ? listed[0]!.projectId : 'desktop-project'
      let moved = ''
      const desktopTool = vi.fn(async (input: { tool: string; arguments: Record<string, unknown> }) => {
        if (input.tool === 'list_projects') {
          return {
            structuredContent: {
              projects: [{
                projectId,
                projectKind: 'local',
                hostId: 'local',
                rootPaths: [project],
              }],
            },
          }
        }
        if (input.tool === 'move_thread_to_project') {
          moved = String(input.arguments.threadId)
          return { structuredContent: { status: 'ok' } }
        }
        if (input.tool === 'list_threads') {
          return {
            structuredContent: {
              threads: [{
                id: moved,
                hostId: 'local',
                projectId,
              }],
            },
          }
        }
        throw new Error('UNEXPECTED_DESKTOP_TOOL')
      })
      const openConfiguration = () =>
        CodexChatConfiguration.open({
          preferences: native.execution!,
          file: path.join(home, 'project-settings.json'),
          ...(mode === 'headless' ? { headlessProjects: projects } : { tool: desktopTool }),
          sandboxAuxiliaryRoot: mailbox,
          request: async (method, params) => {
            try {
              return await backend!.nativeRequest(method, params)
            } catch (error) {
              nativeErrors.push(`${method}: ${String(error)}`)
              throw error
            }
          },
        })
      configuration = await openConfiguration()
      const applyProject = vi.spyOn(configuration, 'applyChannel')
      const catalog = async () => [{
        providerId: 'fixture',
        pluginId: 'fixture',
        models: [{ id: 'fixture-model', label: 'fixture', aliases: [] }],
      }]
      const suite = new SessionNativeOperations(
        {
          nativeRequest: async (method, params) => {
            try {
              return await backend!.nativeRequest(method, params)
            } catch (error) {
              nativeErrors.push(`suite ${method}: ${String(error)}`)
              throw error
            }
          },
        },
        {
          prepareThreadResume: async () => ({ kind: 'resume', resumeToken: 'headless', configOverrides: {} }),
          completeThreadResume: async () => true,
        },
        catalog,
        events.events,
        params => configuration!.prepare('thread/start', params),
        true,
      )
      const source = await backend.nativeRequest('thread/start', {
        cwd: project,
        modelProvider: 'fixture',
        model: 'fixture-model',
        sandbox: 'danger-full-access',
        approvalPolicy: 'never',
      }) as { thread: { id: string } }
      const turn = await backend.nativeRequest('turn/start', {
        threadId: source.thread.id,
        input: [{ type: 'text', text: 'Parent task.', text_elements: [] }],
      }) as { turn: { id: string } }
      await vi.waitFor(() => expect(held).toHaveLength(1), { timeout: 20_000 })
      const store = await ChannelAgentCodexStore.open(path.join(home, 'agent-codex'))
      let manager = new ChannelAgentCodexSessions({
        store,
        suite,
        configuration,
        execution: native.execution!,
        catalog,
      })
      const selection = { runtime: 'codex', providerId: 'fixture', model: 'fixture-model', projectId: projectId! }
      const result = await manager.call('create', {
        runtime: 'codex',
        kind: 'task',
        operationId: 'native-test',
        params: { prompt: 'CHILD_SYNTHETIC_PROMPT' },
      }, {
        owner: 'actor',
        source: source.thread.id,
        turn: turn.turn.id,
        sourceSelection: selection,
        guard: async () => true,
        validate: async () => true,
      })
      if (result.status !== 'started') {
        const id = String(result.sessionId)
        throw new Error(`Native child creation failed: ${
          JSON.stringify({
            result,
            stored: await store.session(id),
            execution: native.execution!.read('local', id),
            nativeErrors,
            applyProject: await applyProject.mock.results[0]?.value,
            turns: await backend.nativeRequest('thread/turns/list', {
              threadId: id,
              limit: 1,
              itemsView: 'notLoaded',
              sortDirection: 'desc',
            })
              .catch(error => String(error)),
            binding: await configuration.call('project', { sessionId: id }),
            thread: await backend.nativeRequest('thread/read', { threadId: id, includeTurns: false }),
          })
        }`)
      }
      expect(result).toMatchObject({ status: 'started', runtime: 'codex' })
      if (mode === 'desktop') {
        expect(desktopTool.mock.calls.some(([input]) => input.tool === 'move_thread_to_project'))
          .toBe(true)
      }
      expect(result.sessionId).not.toBe(source.thread.id)
      await vi.waitFor(() => expect(bodies.some(body => body.includes('CHILD_SYNTHETIC_PROMPT'))).toBe(true), {
        timeout: 20_000,
      })
      const child = await store.session(String(result.sessionId))
      expect(child).toMatchObject({ state: 'ready', projectId, cwd: project, owner: 'actor' })
      expect(
        await manager.call('read', { runtime: 'codex', sessionId: result.sessionId, view: 'thread' }, {
          owner: 'actor',
          source: source.thread.id,
          turn: turn.turn.id,
          sourceSelection: selection,
          guard: async () => true,
          validate: async () => true,
        }),
      ).toMatchObject({ status: 'observed' })
      await vi.waitFor(() => expect(events.events.turnStatus(String(result.sessionId))?.status).toBe('completed'), {
        timeout: 20_000,
      })
      const scoped = {
        owner: 'actor',
        source: source.thread.id,
        turn: turn.turn.id,
        sourceSelection: selection,
        guard: async () => true,
        validate: async () => true,
      }
      const history = await manager.call('read', {
        runtime: 'codex',
        sessionId: result.sessionId,
        view: 'turns',
        params: { limit: 5 },
      }, scoped)
      expect(JSON.stringify(history)).toContain('CHILD_SYNTHETIC_FINAL')
      await configuration.close()
      configuration = await openConfiguration()
      manager = new ChannelAgentCodexSessions({ store, suite, configuration, execution: native.execution!, catalog })
      expect(
        await manager.call('read', {
          runtime: 'codex',
          sessionId: result.sessionId,
          view: 'thread',
        }, scoped),
      ).toMatchObject({ status: 'observed' })
      const next = await manager.call('send', {
        runtime: 'codex',
        sessionId: result.sessionId,
        operationId: 'next-turn',
        mode: 'start',
        params: { input: [{ type: 'text', text: 'CHILD_HELD_PROMPT', text_elements: [] }] },
      }, scoped)
      expect(next).toMatchObject({ status: 'accepted' })
      await vi.waitFor(() => expect(held).toHaveLength(2), { timeout: 20_000 })
      expect(
        await manager.call('interrupt', {
          runtime: 'codex',
          sessionId: result.sessionId,
          turnId: next.turnId,
          operationId: 'interrupt-turn',
        }, scoped),
      ).toMatchObject({ status: 'interrupted' })
    } finally {
      for (const response of held) response.destroy()
      await configuration?.close()
      await backend?.close()
      await authority?.close()
      events.close()
      model.closeAllConnections()
      await new Promise<void>(resolve => model.close(() => resolve()))
      await rm(root, { recursive: true, force: true })
    }
  },
  90_000,
)
