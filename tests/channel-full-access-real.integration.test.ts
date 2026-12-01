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
  'preserves verified full access for a real empty Codex target before its first turn',
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cx-empty-codex-'))
    const project = path.join(root, 'project'), codexHome = path.join(root, 'codex-home')
    await mkdir(path.join(project, '.git'), { recursive: true })
    await mkdir(codexHome)
    await writeFile(
      path.join(codexHome, 'config.toml'),
      [
        'model_provider = "fixture"',
        'model = "fixture-model"',
        '[model_providers.fixture]',
        'name = "Fixture"',
        'base_url = "http://127.0.0.1:1/v1"',
        'wire_api = "responses"',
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
    const server = await startLocalCodexAppServer({
      id: 'fixture',
      kind: 'local-codex',
      displayName: 'Fixture',
      sourceProviderId: 'codex',
      codexExecutable: process.env.CORDISX_REAL_EMPTY_CODEX!,
      codexHome,
      enabled: true,
      timeoutMs: 15_000,
    }, {
      environment: { PATH: process.env.PATH, HOME: root, TMPDIR: process.env.TMPDIR, NO_PROXY: '127.0.0.1,localhost' },
      experimentalApi: true,
    })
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
      if (next.captureId) await preferences.abandon(next.captureId)
      expect(methods).not.toContain('turn/start')
      expect(methods).not.toContain('thread/resume')
      expect(methods).not.toContain('thread/settings/update')
    } finally {
      await configuration.close()
      await preferences.close()
      await server.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  30_000,
)
