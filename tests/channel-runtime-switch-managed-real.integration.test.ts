import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it, vi } from 'vitest'
import {
  createDefaultHomeConfig,
  ensureHomeConfig,
  loadHomeConfig,
  resolveHomeConfigPath,
} from '../packages/cli/src/config/home-config.js'
import { ChannelNativeSessions } from '../packages/cli/src/launcher/channel-native-sessions.js'
import { ChannelAcpWorker } from '../packages/cli/src/launcher/channel-acp-worker.js'
import { ChannelConversationStore } from '../packages/cli/src/launcher/channel-conversation-store.js'
import { ChannelConversationTools } from '../packages/cli/src/launcher/channel-conversation-tools.js'
import { connectExistingTerminalProvider } from '../packages/cli/src/launcher/existing-terminal-provider-rpc.js'
import { headlessSessionToolCall } from '../packages/cli/src/launcher/headless-session-dynamic-tools.js'
import { configuredChannelManagementToolHandler } from '../packages/cli/src/cli/channel-consumer-composition.js'
import { processStartIdentity } from '../packages/cli/src/cli/supervisor-state.js'
import { startPluginManagementRpcServer } from '../packages/cli/src/launcher/management-rpc.js'
import { identity as channelIdentity } from '../packages/cli/src/launcher/channel-conversation-refs.js'
import type { PluginManagementService } from '../packages/cli/src/management/service.js'
import { a, channel, fixture, message, settle } from './helpers/channel-conversation-fixture.js'

// Opt in with an already-running authorized CordisX model provider and model.
// Only synthetic Channel content is sent; the short-lived gateway credential is
// kept in memory and released through the existing owner when the worker closes.
it.skipIf(!process.env.CORDISX_REAL_SWITCH_PROVIDER || !process.env.CORDISX_REAL_SWITCH_MODEL)(
  'hands a simulated Channel to real DSH and a real managed Responses model',
  async () => {
    const providerId = process.env.CORDISX_REAL_SWITCH_PROVIDER!
    const model = process.env.CORDISX_REAL_SWITCH_MODEL!
    const configPath = resolveHomeConfigPath({ env: process.env })
    const ownerConfig = await loadHomeConfig(configPath)
    const app = ownerConfig.apps.codex ?? ownerConfig.apps[ownerConfig.defaultApp]
    const profileId = app?.defaultProfile
    if (!profileId) throw new Error('REAL_MODEL_OWNER_UNAVAILABLE')
    const request = await connectExistingTerminalProvider({
      homeDir: path.dirname(configPath),
      profileId,
      appIds: Object.entries(ownerConfig.apps).filter(([, value]) => Object.hasOwn(value.profiles, profileId)).map(
        ([id]) => id,
      ),
    })
    const leases = new Map<string, ReturnType<typeof setInterval>>()
    const releases: Promise<unknown>[] = []
    const diagnostics: string[] = []
    const realWorkerStart = ChannelAcpWorker.start
    const workerStart = vi.spyOn(ChannelAcpWorker, 'start').mockImplementation(async input => {
      diagnostics.push('worker-start')
      try {
        const worker = await realWorkerStart(input)
        diagnostics.push('worker-ready')
        return worker
      } catch (error) {
        const code = error instanceof Error && /^[A-Z_]{3,80}$/u.test(error.message) ? error.message : 'WORKER_ERROR'
        diagnostics.push(code)
        throw error
      }
    })
    const release = (id: string) => {
      const timer = leases.get(id)
      if (!timer) return
      clearInterval(timer)
      leases.delete(id)
      releases.push(request({ kind: 'release', leaseId: id }).catch(() => undefined))
    }
    const connect = async (selectedProvider: string, selectedModel: string, signal: AbortSignal) => {
      diagnostics.push('connect-start')
      if (signal.aborted || selectedProvider !== providerId || selectedModel !== model) {
        throw new Error('REAL_MODEL_SELECTION_UNAVAILABLE')
      }
      const prepared = await request({ kind: 'prepare', providerId, model })
      if (prepared.kind !== 'prepared') throw new Error('REAL_MODEL_LEASE_UNAVAILABLE')
      diagnostics.push('lease-prepared')
      const id = prepared.leaseId
      const timer = setInterval(() => void request({ kind: 'renew', leaseId: id }).catch(() => undefined), 20_000)
      timer.unref()
      leases.set(id, timer)
      try {
        const value = prepared.provider,
          auth = value.auth as {
            command?: unknown
            args?: unknown
            cwd?: unknown
            timeout_ms?: unknown
          } | undefined
        if (typeof value.base_url !== 'string') throw new Error('REAL_MODEL_LEASE_UNAVAILABLE')
        if (!auth && value.requires_openai_auth === false) {
          diagnostics.push('local-no-auth')
          return {
            baseUrl: value.base_url,
            headers: {},
            protocols: ['openai-responses' as const],
            dispose: () => release(id),
          }
        }
        if (
          !auth || typeof auth.command !== 'string'
          || !path.isAbsolute(auth.command) || typeof auth.cwd !== 'string' || !path.isAbsolute(auth.cwd)
          || !Array.isArray(auth.args) || !auth.args.every(item => typeof item === 'string')
        ) throw new Error('REAL_MODEL_LEASE_UNAVAILABLE')
        const answer = await promisify(execFile)(auth.command, auth.args, {
          cwd: auth.cwd,
          timeout: typeof auth.timeout_ms === 'number' ? Math.min(auth.timeout_ms, 10_000) : 5_000,
          maxBuffer: 65_536,
          signal,
        })
        const token = answer.stdout.trim()
        if (!token || /[\u0000-\u0020\u007f]/u.test(token)) throw new Error('REAL_MODEL_LEASE_UNAVAILABLE')
        diagnostics.push('credential-ready')
        return {
          baseUrl: value.base_url,
          headers: { authorization: `Bearer ${token}` },
          protocols: ['openai-responses' as const],
          dispose: () => release(id),
        }
      } catch {
        diagnostics.push('credential-unavailable')
        release(id)
        throw new Error('REAL_MODEL_LEASE_UNAVAILABLE')
      }
    }
    const root = await mkdtemp(path.join(os.tmpdir(), 'cx-live-handoff-'))
    let tools: ChannelConversationTools | undefined
    let native: ChannelNativeSessions | undefined
    let server: Awaited<ReturnType<typeof startPluginManagementRpcServer>> | undefined
    try {
      const f = await fixture(undefined, false)
      const config = createDefaultHomeConfig()
      const channelTools = tools = new ChannelConversationTools(() => f.access, f.consumer)
      const channelCalls = vi.spyOn(channelTools, 'call')
      const fixtureConfig = path.join(root, 'config.json')
      await ensureHomeConfig(fixtureConfig)
      const identity = await processStartIdentity(process.pid)
      server = await startPluginManagementRpcServer({
        homeDir: root,
        appId: 'codex',
        profileId: 'default',
        configPath: fixtureConfig,
        generation: 'synthetic-fixture',
        processStartedAt: identity!,
        service: {} as PluginManagementService,
        channel: configuredChannelManagementToolHandler(channelTools).channel!,
      })
      const activeNative = native = new ChannelNativeSessions({
        bridge: () => undefined,
        nativeRequest: vi.fn() as never,
        cwd: root,
        execution: { defaults: async () => ({ settings: {} }) } as never,
        configuration: { validateProject: async () => {}, prepareProject: async () => ({ cwd: root }) } as never,
        cli: {
          node: process.execPath,
          entry: fileURLToPath(new URL('../packages/cli/dist/src/cli.js', import.meta.url)),
          home: root,
          profile: 'default',
        },
        models: async () => ({ status: 'ok', providers: [{ providerId, models: [{ id: model, label: model }] }] }),
        external: {
          config: async () => config,
          env: {
            HOME: root,
            DSH_HOME: path.join(root, '.dsh'),
            PATH: process.env.PATH,
            NO_PROXY: '127.0.0.1,localhost',
          },
          managed: id => id === providerId,
          connect,
          channel: (operation, value, metadata) => channelTools.call(operation, value, metadata),
        },
      })
      const store = (f.consumer as unknown as { store: ChannelConversationStore }).store
      let sourceFinished = false
      const actualCompletion = activeNative.completion.bind(activeNative)
      vi.spyOn(activeNative, 'completion').mockImplementation(async (id, ...args) =>
        id === a
          ? { state: sourceFinished ? 'completed' : 'running', text: 'source settled' }
          : await actualCompletion(id, ...args)
      )
      const actualIdle = activeNative.idle.bind(activeNative),
        actualSelection = activeNative.taskSelection.bind(activeNative)
      vi.spyOn(activeNative, 'idle').mockImplementation(async id => id === a ? true : await actualIdle(id))
      vi.spyOn(activeNative, 'taskSelection').mockImplementation(async id =>
        id === a
          ? { providerId: 'synthetic-source', model: 'synthetic-source', projectId: 'synthetic-project' }
          : await actualSelection(id)
      )
      await f.consumer.policySet({ enabled: true, autoReply: true }, 0)
      await f.consumer.bind({ channel: channel(), mode: 'deliver', autoReply: true }, a)
      await f.consumer.taskSettings.call('task-config-set', {
        config: {
          externalRuntimePermissions: 'runtime-managed',
          permissions: [{
            id: 'alice',
            effect: 'allow',
            userIds: ['alice'],
            fields: ['runtime', 'providerId', 'model', 'projectId'],
          }],
        },
        expectedRevision: 0,
      })
      const historyMarker = 'SYNTHETIC_HANDOFF_HISTORY_OK'
      f.native.completion.mockResolvedValue({ state: 'completed', text: historyMarker } as never)
      await f.consumer.receive('prior-exchange', message('prior-exchange', 'What was the synthetic result?'))
      await vi.waitFor(async () => {
        await settle(f.consumer)
        expect(
          Object.values(store.snapshot().jobs).some(job =>
            job.recordId === 'prior-exchange' && job.state === 'completed'
          ),
        )
          .toBe(true)
      })
      const priorJob = Object.values(store.snapshot().jobs).find(job => job.recordId === 'prior-exchange')!
      const priorEvent = store.snapshot().inputs['prior-exchange']!.input.source.event
      const priorDelivery = `delivery:${channelIdentity([priorJob.id, priorEvent])}`
      Object.assign(f.runtime, {
        confirmedDeliveryTexts: (requests: { id: string }[]) =>
          requests.map(request => request.id === priorDelivery ? { text: historyMarker, truncated: false } : undefined),
      })
      const priorNotifications = f.runtime.notifyOnce.mock.calls.length
      f.native.completion.mockResolvedValue({ state: 'running' } as never)
      const incoming = message('live-natural', `请切换到 dsh 和 ${model} 继续合成测试。`)
      await f.consumer.receive('live-natural', incoming)
      await vi.waitFor(async () => {
        await settle(f.consumer)
        expect(
          Object.values(store.snapshot().jobs).some(job => job.recordId === 'live-natural' && job.state === 'running'),
        ).toBe(true)
      })
      ;(f.consumer as unknown as { input: { native: () => unknown } }).input.native = () => activeNative
      f.consumer.setNativeExtras(() => activeNative)
      const turnId = Object.values(store.snapshot().jobs).find(job => job.recordId === 'live-natural')!.turnId!
      const result = await headlessSessionToolCall(
        {
          tool: 'channel_runtime_switch',
          threadId: a,
          turnId,
          arguments: {
            settings: { runtime: 'dsh', model },
            summary:
              'Synthetic test task: read the earlier confirmed exchange using channel_runtime_switch_history or the configured runtime-switch-history CLI. Reply to this Channel with exactly the assistant text returned by that history tool.',
          },
        },
        async () => ({ status: 'unavailable' }),
        (operation, value, metadata) => channelTools.call(operation, value, metadata),
      )
      expect(result).toMatchObject({ success: true })
      expect(JSON.stringify(result)).toContain('accepted')
      sourceFinished = true
      await vi.waitFor(async () => {
        await settle(f.consumer)
        expect(['applied', 'failed', 'unknown']).toContain(
          Object.values(store.snapshot().runtimeSwitches ?? {})[0]?.state,
        )
      }, { timeout: 45_000, interval: 250 })
      const status = Object.values(store.snapshot().runtimeSwitches ?? {})[0]!
      if (status.state !== 'applied') {
        throw new Error(JSON.stringify({ state: status.state, code: status.code, diagnostics }))
      }
      await vi.waitFor(async () => {
        await settle(f.consumer)
        expect(
          Object.values(store.snapshot().jobs).some(job =>
            job.id.startsWith('channel:runtime-switch:') && job.state === 'completed'
          ),
        ).toBe(true)
      }, { timeout: 100_000, interval: 500 })
      const bound = f.consumer.bindings()[0]!.sessionId
      expect(bound).toMatch(/^cx-acp-/u)
      expect(store.snapshot().externalSessions?.[bound]).toMatchObject({ runtime: 'dsh', providerId, model })
      expect(workerStart).toHaveBeenCalledOnce()
      expect(channelCalls.mock.calls.some(([operation]) => operation === 'runtime-switch-history')).toBe(true)
      expect(JSON.stringify(f.runtime.notifyOnce.mock.calls.slice(priorNotifications))).toContain(historyMarker)
    } finally {
      tools?.dispose()
      await native?.close().catch(() => undefined)
      await server?.close().catch(() => undefined)
      workerStart.mockRestore()
      for (const id of [...leases.keys()]) release(id)
      await Promise.allSettled(releases)
      await rm(root, { recursive: true, force: true })
    }
  },
  125_000,
)
