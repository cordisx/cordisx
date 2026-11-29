import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { createDefaultHomeConfig, ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ChatExecutionPreferences } from '../packages/cli/src/launcher/chat-execution-preferences.js'
import { CodexChatConfiguration } from '../packages/cli/src/launcher/codex-chat-configuration.js'
import { HeadlessProjectCatalog } from '../packages/cli/src/launcher/headless-project-catalog.js'
import { createChannelNativeSession } from '../packages/cli/src/launcher/channel-native-composition.js'
import { ChannelAcpWorker } from '../packages/cli/src/launcher/channel-acp-worker.js'
import { fixture, message, settle } from './helpers/channel-conversation-fixture.js'

it.each(['permission', 'project'] as const)(
  'rechecks %s while switching an external headless session',
  async revoked => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cx-external-project-')))
    const workspace = path.join(root, 'workspace'), project = path.join(workspace, 'repo')
    const home = path.join(root, 'cordisx'), configPath = path.join(home, 'config.json')
    await mkdir(path.join(project, '.git'), { recursive: true })
    await mkdir(home, { mode: 0o700 })
    await ensureHomeConfig(configPath)
    const config = {
      ...createDefaultHomeConfig(),
      providers: [{
        id: 'service',
        kind: 'model-service' as const,
        displayName: 'Service',
        baseUrl: 'https://example.test/v1',
        apiKeyEnv: 'KEY',
        protocols: ['openai-completions' as const],
        models: { shared: ['model', 'model-2'] },
      }],
      environmentVariables: [{ name: 'KEY', value: 'synthetic-key', enabled: true }],
    }
    await writeFile(configPath, JSON.stringify(config))
    const preferences = await ChatExecutionPreferences.open({
      file: path.join(root, 'execution.json'),
      configPath,
      appId: 'codex',
      profileId: 'default',
    })
    const projects = await HeadlessProjectCatalog.open(workspace)
    const configuration = await CodexChatConfiguration.open({
      preferences,
      file: path.join(root, 'configuration.json'),
      request: vi.fn() as never,
      headlessProjects: projects,
    })
    const [{ projectId }] = await configuration.projects()
    const request = vi.fn(async () => ({ stopReason: 'end_turn' }))
    let releaseResume!: () => void
    const resuming = new Promise<void>(resolve => {
      releaseResume = resolve
    })
    const resume = vi.fn(() => resuming)
    const worker = vi.spyOn(ChannelAcpWorker, 'start').mockImplementation(async () =>
      ({
        create: async () => 'native-session',
        resume,
        close: async () => {},
        transport: { request, notify: async () => {}, closed: new Promise<void>(() => {}) },
      }) as unknown as ChannelAcpWorker
    )
    const control = {
      nativeRequest: vi.fn(),
      subscribeNativeApprovals: () => () => {},
      subscribeContinuationEvents: () => () => {},
    }
    const native = createChannelNativeSession({
      options: { managedCatalog: { homeDir: home, profileId: 'fixture' } } as never,
      codexHome: path.join(root, 'codex'),
      selection: async () => undefined,
      bridge: () => undefined,
      control: control as never,
      execution: preferences,
      configuration,
      models: async () => ({}),
    })
    const f = await fixture(undefined, false)
    ;(f.consumer as unknown as { input: { native: () => unknown } }).input.native = () => native
    f.consumer.setNativeExtras(() => native)
    try {
      expect(
        await native.start('missing-project', message('missing'), undefined, undefined, undefined, undefined, {
          runtime: 'dsh',
          providerId: 'service',
          model: 'model',
        }),
      ).toMatchObject({ state: 'failed', code: 'EXTERNAL_PROJECT_REQUIRED' })
      expect(
        await native.start('invalid-project', message('invalid'), undefined, undefined, undefined, undefined, {
          runtime: 'dsh',
          providerId: 'service',
          model: 'model',
          projectId: 'not-authorized',
        }),
      ).toMatchObject({ state: 'failed', code: 'EXTERNAL_SETTINGS_UNAVAILABLE' })
      expect(worker).not.toHaveBeenCalled()
      expect(
        await native.start('unsupported-execution', message('execution'), undefined, undefined, undefined, undefined, {
          runtime: 'dsh',
          providerId: 'service',
          model: 'model',
          projectId,
        }, { execution: 'read-only' }),
      ).toMatchObject({ state: 'failed', code: 'EXTERNAL_EXECUTION_SETTINGS_UNAVAILABLE' })
      expect(worker).not.toHaveBeenCalled()
      await f.consumer.policySet({ enabled: true, autoCreate: true, autoReply: true }, 0)
      await f.consumer.taskSettings.call('task-config-set', {
        config: { defaults: { runtime: 'dsh', providerId: 'service', model: 'model', projectId } },
        expectedRevision: 0,
      })
      await preferences.setDefaults({ execution: 'workspace-write', approval: 'on-request' }, 0)
      await f.consumer.receive('blocked-profile', message('blocked-profile'))
      await vi.waitFor(async () => {
        await settle(f.consumer)
        expect(f.consumer.status().jobs).toEqual(expect.arrayContaining([
          expect.objectContaining({ state: 'failed', code: 'EXTERNAL_RUNTIME_CONSENT_REQUIRED' }),
        ]))
      })
      expect(worker).not.toHaveBeenCalled()
      await f.consumer.taskSettings.call('task-config-set', {
        config: {
          externalRuntimePermissions: 'runtime-managed',
          defaults: { runtime: 'dsh', providerId: 'service', model: 'model', projectId },
        },
        expectedRevision: 1,
      })
      await f.consumer.receive('incoming-project', message('message-project'))
      await vi.waitFor(async () => {
        await settle(f.consumer)
        expect(f.consumer.status().jobs).toEqual(
          expect.arrayContaining([expect.objectContaining({ state: 'completed' })]),
        )
      })
      expect(worker).toHaveBeenCalledWith(expect.objectContaining({ cwd: project }))
      const sessionId = f.consumer.bindings()[0]!.sessionId!
      expect(await native.taskSelection(sessionId)).toMatchObject({ projectId })
      expect((await preferences.defaults()).settings).toMatchObject({
        execution: 'workspace-write',
        approval: 'on-request',
      })
      const switching = native.applyTaskSelection(sessionId, {
        runtime: 'dsh',
        providerId: 'service',
        model: 'model-2',
        projectId,
      })
      await vi.waitFor(() => expect(resume).toHaveBeenCalledOnce())
      if (revoked === 'permission') {
        await f.consumer.taskSettings.call('task-config-set', {
          config: { defaults: { runtime: 'dsh', providerId: 'service', model: 'model', projectId } },
          expectedRevision: 2,
        })
      } else {
        await rm(path.join(project, '.git'), { recursive: true })
      }
      releaseResume()
      expect(await switching).toMatchObject({ status: 'reconciliation-required' })
      expect(request).toHaveBeenCalledOnce()
      if (revoked === 'permission') {
        expect(await native.start('resume-revoked', message('resume-revoked'), sessionId))
          .toMatchObject({ state: 'failed', code: 'EXTERNAL_RUNTIME_CONSENT_REQUIRED' })
        await f.consumer.taskSettings.call('task-config-set', {
          config: {
            externalRuntimePermissions: 'runtime-managed',
            defaults: { runtime: 'dsh', providerId: 'service', model: 'model', projectId },
          },
          expectedRevision: 3,
        })
        await rm(path.join(project, '.git'), { recursive: true })
      }
      expect(await native.start('resume-missing-project', message('resume'), sessionId))
        .toMatchObject({ state: 'failed', code: 'PROJECT_AUTHORITY_UNAVAILABLE' })
      expect(request).toHaveBeenCalledOnce()
    } finally {
      releaseResume?.()
      await native.close()
      await configuration.close()
      await preferences.close()
      worker.mockRestore()
      await rm(root, { recursive: true, force: true })
    }
  },
)
