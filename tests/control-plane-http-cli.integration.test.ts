import { access, mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Ajv2020 from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import { afterEach, describe, expect, test } from 'vitest'
import { CodexCommandRejected, runCodexCommand } from '../packages/cli/src/cli/codex-command.js'
import { parseCodexCommand } from '../packages/cli/src/cli/codex-command-parse.js'
import { prepareCliCommand } from '../packages/cli/src/cli/run-command-dispatch.js'
import { startOwnerControlPlane } from '../packages/cli/src/cli/service-owner-web.js'
import { CordisXTaskCommandError, runTaskCommand } from '../packages/cli/src/cli/task-command.js'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import {
  type ControlPlanePlatformSource,
  type ControlPlaneTaskEventEnvelopeV1,
  createControlPlaneHttpClient,
  discoverControlPlaneEndpoint,
} from '../packages/cli/src/control-plane/index.js'
import type { PluginManagementService } from '../packages/cli/src/management/service.js'
import type {
  CordisXModelDescriptor,
  CordisXPlatformResult,
  CordisXSessionProjection,
  CordisXSessionSummary,
} from '../packages/cli/src/platform-contracts.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

function okResult<Value>(value: Value): CordisXPlatformResult<Value> {
  return {
    contract: 'cordisx.platform-result/v1',
    schemaVersion: 1,
    ok: true,
    value,
  }
}

function errResult(
  code: 'task-not-found' | 'turn-not-found' | 'invalid-request',
  message: string,
): CordisXPlatformResult<never> {
  return {
    contract: 'cordisx.platform-result/v1',
    schemaVersion: 1,
    ok: false,
    error: {
      contract: 'cordisx.platform-diagnostic/v1',
      schemaVersion: 1,
      code,
      message,
      retryable: false,
    },
  }
}

function createIntegrationPlatform() {
  const sessions = new Map<
    string,
    {
      summary: CordisXSessionSummary
      connectionState: 'ready' | 'resume-required'
      turns: {
        id: string
        state: 'in-progress' | 'completed' | 'interrupted'
        items: { id: string; kind: 'user-message' | 'assistant-message'; text?: string }[]
      }[]
    }
  >()
  let sCount = 0
  let tCount = 0

  const models: CordisXModelDescriptor[] = [
    {
      contract: 'cordisx.platform-model-descriptor/v1',
      schemaVersion: 1,
      ref: { providerId: 'openai', modelId: 'gpt-5.4' },
      label: 'GPT-5.4',
      isDefault: true,
      features: ['fast-mode/v1', 'image', 'reasoning-effort/low', 'reasoning-effort/medium', 'reasoning-effort/high'],
    },
    {
      contract: 'cordisx.platform-model-descriptor/v1',
      schemaVersion: 1,
      ref: { providerId: 'acp-agy-default', modelId: 'gemini-2.5-pro' },
      label: 'Gemini 2.5 Pro',
      isDefault: true,
      features: ['image'],
    },
  ]

  const keyFor = (p: string, s: string) => `${p}::${s}`

  const platform: ControlPlanePlatformSource = {
    listModels: async () => okResult(models),
    listRuntimeTargets: async () =>
      okResult({
        contract: 'cordisx.platform-runtime-model-catalog/v1',
        schemaVersion: 1,
        targets: [
          {
            runtimeId: 'codex',
            runtimeLabel: 'Codex',
            serviceId: 'openai',
            serviceLabel: 'OpenAI',
            model: models[0]!,
          },
          {
            runtimeId: 'agy',
            runtimeLabel: 'AGY',
            serviceId: 'agy-default',
            serviceLabel: 'AGY Default',
            model: models[1]!,
          },
        ],
      }),
    listTasks: async input => {
      let all = [...sessions.values()].map(item => item.summary)
      if (input.providerIds?.length) {
        all = all.filter(item => input.providerIds!.includes(item.ref.providerId))
      }
      return okResult({
        contract: 'cordisx.platform-session-page/v1',
        schemaVersion: 1,
        sessions: all.slice(0, input.limit ?? 50),
      })
    },
    readTask: async ({ session }) => {
      const found = sessions.get(keyFor(session.providerId, session.remoteSessionId))
      if (!found) return errResult('task-not-found', `Task ${session.remoteSessionId} not found`)
      const proj: CordisXSessionProjection = {
        ...found.summary,
        connectionState: found.connectionState,
        turns: found.turns.map(t => ({
          contract: 'cordisx.platform-turn/v1',
          schemaVersion: 1,
          id: t.id,
          state: t.state,
          items: t.items.map(i => ({
            contract: 'cordisx.platform-turn-item/v1',
            schemaVersion: 1,
            id: i.id,
            kind: i.kind,
            ...(i.text !== undefined ? { text: i.text } : {}),
          })),
        })),
      }
      return okResult(proj)
    },
    createTask: async input => {
      sCount += 1
      const remoteSessionId = `thr_${sCount}`
      const runtimeId = input.model.providerId.startsWith('acp-agy-') ? 'agy' : 'codex'
      const now = new Date().toISOString()
      const fastMode = input.settings && 'fastMode' in input.settings ? input.settings.fastMode : undefined
      const reasoningEffort = input.settings?.reasoningEffort
      const summary: CordisXSessionSummary = {
        contract: 'cordisx.platform-session-summary/v1',
        schemaVersion: 1,
        ref: { providerId: input.model.providerId, remoteSessionId },
        hostId: 'codex',
        runtimeId,
        cwd: input.cwd,
        model: input.model,
        state: 'active',
        ...(typeof fastMode === 'boolean' ? { fastMode } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        createdAt: now,
        updatedAt: now,
      }
      sessions.set(keyFor(input.model.providerId, remoteSessionId), {
        summary,
        connectionState: 'ready',
        turns: [],
      })
      return okResult(summary)
    },
    submitTurn: async input => {
      const rec = sessions.get(keyFor(input.session.providerId, input.session.remoteSessionId))
      if (!rec) return errResult('task-not-found', 'Not found')
      tCount += 1
      const turnId = `turn_${tCount}`
      rec.turns.push({
        id: turnId,
        state: 'in-progress',
        items: [{ id: `u_${tCount}`, kind: 'user-message', text: input.message }],
      })
      return okResult({
        contract: 'cordisx.platform-turn-submission/v1',
        schemaVersion: 1,
        session: input.session,
        turnId,
        acceptedAt: new Date().toISOString(),
      })
    },
    controlTask: async input => {
      const rec = sessions.get(keyFor(input.session.providerId, input.session.remoteSessionId))
      if (!rec) return errResult('task-not-found', 'Not found')
      if (input.action === 'rename-v1') {
        rec.summary = { ...rec.summary, title: input.title }
      } else if (input.action === 'continue') {
        rec.connectionState = 'ready'
      }
      return okResult({
        contract: 'cordisx.platform-task-lifecycle-outcome/v1',
        schemaVersion: 1,
        action: input.action,
        session: rec.summary,
      })
    },
    controlTurn: async input => {
      const rec = sessions.get(keyFor(input.session.providerId, input.session.remoteSessionId))
      if (!rec) return errResult('task-not-found', 'Not found')
      const active = rec.turns.find(t => t.id === input.turnId && t.state === 'in-progress')
      if (!active) return errResult('turn-not-found', `Turn ${input.turnId} not active`)
      if (input.action === 'steer') {
        active.items.push({ id: `steer_${Date.now()}`, kind: 'user-message', text: input.message })
      } else if (input.action === 'interrupt') {
        active.state = 'interrupted'
      }
      return okResult({
        contract: 'cordisx.platform-turn-control-outcome/v1',
        schemaVersion: 1,
        action: input.action,
        session: input.session,
        turnId: active.id,
      })
    },
  }

  return {
    platform,
    completeTurn(providerId: string, sessionId: string, turnId: string, outputText: string) {
      const rec = sessions.get(keyFor(providerId, sessionId))
      const turn = rec?.turns.find(t => t.id === turnId)
      if (turn) {
        turn.state = 'completed'
        turn.items.push({ id: `a_${turnId}`, kind: 'assistant-message', text: outputText })
      }
    },
  }
}

async function loadSiblingProtocolValidator(): Promise<Ajv2020 | undefined> {
  const testDir = path.dirname(fileURLToPath(import.meta.url))
  const schemasDir = path.resolve(testDir, '../../cordisx-protocol/schemas')
  try {
    await access(path.join(schemasDir, 'control-plane-tasks.v1.schema.json'))
  } catch {
    return undefined
  }
  const ajv = new Ajv2020({ strict: true, allErrors: true })
  addFormats(ajv)
  const files = [
    'control-plane-common.v1.schema.json',
    'control-plane-runtimes.v1.schema.json',
    'control-plane-tasks.v1.schema.json',
    'control-plane-providers.v1.schema.json',
    'control-plane-plugins.v1.schema.json',
  ]
  for (const file of files) {
    const raw = JSON.parse(await readFile(path.join(schemasDir, file), 'utf8')) as Record<string, unknown>
    ajv.addSchema(raw)
  }
  return ajv
}

describe('Control Plane Loopback HTTP/JSON+SSE & Symmetrical CLI Integration', () => {
  test('enforces bearer auth & browser origin rejection, validates wire envelopes against protocol schemas, and streams SSE events', async () => {
    const homeDir = await makeTempDir('cx-cp-http-')
    const configPath = path.join(homeDir, 'config.json')
    await ensureHomeConfig({ configPath })

    const fake = createIntegrationPlatform()
    let pluginEnabled = true
    const fakePluginMgmt = {
      query: async () => ({
        profileId: 'default',
        revision: 1,
        activationRevision: 1,
        runtime: { kind: 'active' as const, mode: 'service' as const },
        plugins: [
          {
            id: 'conversations',
            name: 'Conversations',
            version: '0.1.1',
            digest: 'sha256:2222222222222222222222222222222222222222222222222222222222222222' as const,
            enabled: pluginEnabled,
            status: pluginEnabled ? ('active' as const) : ('disabled' as const),
            dependencies: [],
            dependents: [],
          },
        ],
        sources: [],
      }),
      plan: async (req: { kind: 'plugin-enable' | 'plugin-disable'; pluginId: string }) => ({
        status: 'planned' as const,
        snapshot: await fakePluginMgmt.query(),
        executionRequest: req,
      }),
      execute: async (req: { kind: 'plugin-enable' | 'plugin-disable'; pluginId: string }) => {
        pluginEnabled = req.kind === 'plugin-enable'
        return { status: 'applied' as const, pendingActivation: false, snapshot: await fakePluginMgmt.query() }
      },
    } as unknown as PluginManagementService

    const ownerCp = await startOwnerControlPlane({
      homeDir,
      configPath,
      appId: 'codex',
      profileId: 'default',
      generation: 'gen-http-test',
      environment: { HOME: homeDir, CORDISX_AIDEN_EXECUTABLE: '/nonexistent/aiden' },
      platform: () => fake.platform,
      pluginManagement: () => fakePluginMgmt,
    })

    const ajv = await loadSiblingProtocolValidator()

    try {
      const discovered = await discoverControlPlaneEndpoint({
        homeDir,
        configPath,
        appId: 'codex',
        profileId: 'default',
      })
      expect(discovered).toBeDefined()
      if (!discovered) return

      // 1. Missing token -> 401 unauthorized
      const unauthRes = await fetch(`${discovered.baseUrl}/runtimes`)
      expect(unauthRes.status).toBe(401)
      const unauthBody = await unauthRes.json()
      expect(unauthBody).toMatchObject({ ok: false, error: { code: 'unauthorized' } })

      // 2. Bad token -> 401 unauthorized
      const badTokenRes = await fetch(`${discovered.baseUrl}/runtimes`, {
        headers: { authorization: 'Bearer cpx_0000000000000000000000000000000000000000000000000000000000000000' },
      })
      expect(badTokenRes.status).toBe(401)

      // 3. Browser Origin header -> 403 forbidden-origin even WITH valid bearer token!
      const originRes = await fetch(`${discovered.baseUrl}/runtimes`, {
        headers: {
          authorization: `Bearer ${discovered.token}`,
          origin: 'https://attacker.example',
        },
      })
      expect(originRes.status).toBe(403)
      const originBody = await originRes.json()
      expect(originBody).toMatchObject({ ok: false, error: { code: 'forbidden-origin' } })

      // 4. Browser Sec-Fetch-Site: cross-site -> 403 forbidden-origin
      const secFetchRes = await fetch(`${discovered.baseUrl}/rpc`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${discovered.token}`,
          'content-type': 'application/json',
          'sec-fetch-site': 'cross-site',
        },
        body: JSON.stringify({ method: 'runtimes.list' }),
      })
      expect(secFetchRes.status).toBe(403)

      // 5. Authenticated RPC & REST + JSON Schema validation + SSE stream
      const client = createControlPlaneHttpClient({
        baseUrl: discovered.baseUrl,
        token: discovered.token,
      })

      const runtimes = await client.runtimes.list()
      expect(runtimes.ok).toBe(true)
      if (ajv) {
        const validateRuntimes = ajv.getSchema(
          'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/control-plane-runtimes.v1.schema.json',
        )!
        expect(validateRuntimes(runtimes)).toBe(true)
      }

      // REST POST /tasks
      const restCreateRes = await fetch(`${discovered.baseUrl}/tasks`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${discovered.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          operationId: 'op_rest_create',
          runtimeId: 'codex',
          prompt: 'Start REST task',
        }),
      })
      expect(restCreateRes.status).toBe(200)
      const created = await restCreateRes.json() as {
        ok: true
        task: { taskId: string; sessionId: string }
        turnId: string
      }
      expect(created.ok).toBe(true)
      if (ajv) {
        const validateCreate = ajv.getSchema(
          'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/control-plane-tasks.v1.schema.json#/$defs/taskCreateResult',
        )!
        expect(validateCreate(created)).toBe(true)
      }

      // Subscribe to SSE events on this task
      const receivedEvents: ControlPlaneTaskEventEnvelopeV1[] = []
      const sub = client.tasks.events({ taskId: created.task.taskId }, event => {
        receivedEvents.push(event)
      })

      // Wait for initial task.snapshot over SSE
      await expect.poll(() => receivedEvents.some(e => e.type === 'task.snapshot'), { timeout: 3000 }).toBe(true)

      // Steer active turn via REST POST /tasks/:id/steer
      const restSteerRes = await fetch(
        `${discovered.baseUrl}/tasks/${encodeURIComponent(created.task.taskId)}/steer`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${discovered.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            operationId: 'op_rest_steer',
            message: 'Include unit tests',
          }),
        },
      )
      expect(restSteerRes.status).toBe(200)
      const steered = await restSteerRes.json()
      expect(steered).toMatchObject({ ok: true, status: 'accepted', turnId: created.turnId })

      // Complete turn and verify SSE receives turn.completed
      fake.completeTurn('openai', created.task.sessionId, created.turnId, 'All tests green!')
      await expect.poll(() => receivedEvents.some(e => e.type === 'turn.completed'), { timeout: 3000 }).toBe(true)
      sub.close()

      if (ajv) {
        const validateEvent = ajv.getSchema(
          'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/control-plane-tasks.v1.schema.json#/$defs/taskEventEnvelope',
        )!
        for (const ev of receivedEvents) {
          expect(validateEvent(ev)).toBe(true)
        }
      }

      // Providers & plugins over HTTP client
      const providers = await client.providers.list()
      expect(providers.ok).toBe(true)
      const plugins = await client.plugins.list()
      expect(plugins).toMatchObject({ ok: true, plugins: [{ id: 'conversations', enabled: true }] })
      const disabled = await client.plugins.disable({ pluginId: 'conversations' })
      expect(disabled).toMatchObject({ ok: true, action: 'disable' })

      if (ajv) {
        expect(
          ajv.getSchema(
            'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/control-plane-providers.v1.schema.json#/$defs/providersListResult',
          )!(providers),
        ).toBe(true)
        expect(
          ajv.getSchema(
            'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/control-plane-plugins.v1.schema.json#/$defs/pluginsListResult',
          )!(plugins),
        ).toBe(true)
        expect(
          ajv.getSchema(
            'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/control-plane-plugins.v1.schema.json#/$defs/pluginToggleResult',
          )!(disabled),
        ).toBe(true)
      }
    } finally {
      await ownerCp.close()
    }
  })

  test('symmetrical CLI (`cordisx task` and `cordisx codex chats send|steer|turn-status`) drives Codex and ACP tasks end-to-end', async () => {
    const homeDir = await makeTempDir('cx-cp-cli-')
    const configPath = path.join(homeDir, 'config.json')
    await ensureHomeConfig({ configPath })
    const env = {
      ...process.env,
      HOME: homeDir,
      CORDISX_HOME: homeDir,
      CORDISX_AIDEN_EXECUTABLE: '/nonexistent/aiden',
    }

    // Offline profile fails cleanly with runtime-unavailable / CODEX_RUNTIME_NOT_RUNNING
    const offlineLines: string[] = []
    await expect(
      runTaskCommand(['list', '--json'], { env, stdout: line => offlineLines.push(line) }),
    ).rejects.toThrow(CordisXTaskCommandError)
    expect(JSON.parse(offlineLines.join('\n'))).toMatchObject({
      ok: false,
      error: { code: 'runtime-unavailable' },
    })

    await expect(
      runCodexCommand(
        ['chats', 'send', '--session', 'thr_1', '--message', 'hi', '--operation', 'op_1'],
        false,
        () => {},
        env,
      ),
    ).rejects.toThrow('CODEX_RUNTIME_NOT_RUNNING')

    // Start live owner Control Plane
    const fake = createIntegrationPlatform()
    const ownerCp = await startOwnerControlPlane({
      homeDir,
      configPath,
      appId: 'codex',
      profileId: 'default',
      generation: 'gen-cli-test',
      environment: env,
      platform: () => fake.platform,
      pluginManagement: () => undefined,
    })

    const execTaskJson = async (argv: readonly string[]) => {
      const out: string[] = []
      await prepareCliCommand(['task', ...argv, '--json'], {
        env,
        cwd: homeDir,
        stdout: line => out.push(line),
      })
      return JSON.parse(out.join('\n'))
    }

    const execCodexJson = async (argv: readonly string[]) => {
      const out: string[] = []
      await runCodexCommand(argv, false, line => out.push(line), env)
      return JSON.parse(out.join('\n'))
    }

    try {
      // 1. `cordisx task runtimes --json`
      const runtimes = await execTaskJson(['runtimes'])
      expect(runtimes.ok).toBe(true)
      expect(runtimes.targets.map((t: { runtimeId: string }) => t.runtimeId)).toEqual(['codex', 'agy'])

      // 2. `cordisx task create` across Codex and AGY
      const codexTask = await execTaskJson([
        'create',
        '--runtime',
        'codex',
        '--model',
        'gpt-5.4',
        '--effort',
        'high',
        '--fast',
        'true',
        '--title',
        'CLI Codex Session',
        '--message',
        'Build control plane',
        '--operation',
        'op_cli_create_codex',
      ])
      expect(codexTask).toMatchObject({
        ok: true,
        status: 'created',
        task: { runtimeId: 'codex', sessionId: 'thr_1', title: 'CLI Codex Session', fastMode: true },
      })

      const agyTask = await execTaskJson([
        'create',
        '--runtime',
        'agy',
        '--message',
        'Audit UI',
      ])
      expect(agyTask).toMatchObject({
        ok: true,
        status: 'created',
        task: { runtimeId: 'agy', sessionId: 'thr_2' },
      })

      // 3. `cordisx task list` & `cordisx task get`
      const listed = await execTaskJson(['list'])
      expect(listed.tasks).toHaveLength(2)

      const got = await execTaskJson(['get', codexTask.task.sessionId])
      expect(got).toMatchObject({
        ok: true,
        task: { taskId: 'openai::thr_1', turnState: 'in-progress', activeTurnId: codexTask.turnId },
      })

      // 4. `cordisx codex chats turn-status` & `cordisx codex chats steer` (without --source-session!)
      expect(
        await parseCodexCommand([
          'chats',
          'steer',
          '--session',
          'thr_1',
          '--message',
          'Keep it minimal',
          '--operation',
          'op_parse_check',
          '--json',
        ]),
      ).toMatchObject({
        operation: 'control-plane:steer',
        input: { runtimeId: 'codex', sessionId: 'thr_1', message: 'Keep it minimal', operationId: 'op_parse_check' },
      })

      const activeStatus = await execCodexJson(['chats', 'turn-status', '--session', 'thr_1', '--json'])
      expect(activeStatus).toMatchObject({ ok: true, status: 'active', turnId: codexTask.turnId })

      const codexSteered = await execCodexJson([
        'chats',
        'steer',
        '--session',
        'thr_1',
        '--message',
        'Add protocol conformance tests',
        '--operation',
        'op_codex_cli_steer',
        '--json',
      ])
      expect(codexSteered).toMatchObject({
        ok: true,
        status: 'accepted',
        sessionId: 'thr_1',
        turnId: codexTask.turnId,
      })

      // Channel `--context` is strictly rejected on local owner chat control
      const channelErrOut: string[] = []
      await expect(
        runCodexCommand(
          [
            'chats',
            'steer',
            '--context',
            'channel_token_abc',
            '--session',
            'thr_1',
            '--message',
            'escalate',
            '--operation',
            'op_chan_reject',
          ],
          false,
          line => channelErrOut.push(line),
          env,
        ),
      ).rejects.toThrow(CodexCommandRejected)
      expect(JSON.parse(channelErrOut.join('\n'))).toMatchObject({
        ok: false,
        error: { code: 'unsupported-operation' },
      })

      // 5. `cordisx task steer` + `cordisx task interrupt` + `cordisx codex chats send` + `cordisx task send` + `resume` + `events`
      const taskSteered = await execTaskJson([
        'steer',
        'openai::thr_1',
        '--turn',
        codexTask.turnId,
        '--message',
        'Verify file sizes <= 1000',
      ])
      expect(taskSteered).toMatchObject({ ok: true, status: 'accepted', turnId: codexTask.turnId })

      const interrupted = await execTaskJson(['interrupt', 'thr_1'])
      expect(interrupted).toMatchObject({ ok: true, status: 'interrupted', turnId: codexTask.turnId })

      const idleStatus = await execCodexJson(['chats', 'turn-status', '--session', 'thr_1'])
      expect(idleStatus).toMatchObject({ ok: true, status: 'idle', sessionId: 'thr_1' })

      const codexSent = await execCodexJson([
        'chats',
        'send',
        '--session',
        'thr_1',
        '--message',
        'Resume work cleanly',
        '--operation',
        'op_codex_cli_send',
        '--json',
      ])
      expect(codexSent).toMatchObject({ ok: true, status: 'accepted', sessionId: 'thr_1' })

      // Replay with identical operationId returns repeated: true
      const codexSentReplay = await execCodexJson([
        'chats',
        'send',
        '--session',
        'thr_1',
        '--message',
        'Resume work cleanly',
        '--operation',
        'op_codex_cli_send',
      ])
      expect(codexSentReplay).toMatchObject({ ok: true, repeated: true, turnId: codexSent.turnId })

      // Complete that turn, then test `cordisx task send` + conflict rejection + `resume` + `events --count 1`
      fake.completeTurn('openai', 'thr_1', codexSent.turnId, 'Completed follow-up.')

      const taskSent = await execTaskJson([
        'send',
        'thr_1',
        '--message',
        'Final check',
        '--operation',
        'op_task_send_final',
      ])
      expect(taskSent).toMatchObject({ ok: true, status: 'accepted' })

      const conflictOut: string[] = []
      await expect(
        runTaskCommand(
          ['send', 'thr_1', '--message', 'Mutated payload', '--operation', 'op_task_send_final', '--json'],
          { env, stdout: line => conflictOut.push(line) },
        ),
      ).rejects.toThrow(CordisXTaskCommandError)
      expect(JSON.parse(conflictOut.join('\n'))).toMatchObject({
        ok: false,
        error: { code: 'operation-conflict' },
      })

      const resumed = await execTaskJson(['resume', 'openai::thr_1'])
      expect(resumed).toMatchObject({ ok: true, status: 'resumed', task: { taskId: 'openai::thr_1' } })

      const eventLines: string[] = []
      await runTaskCommand(['events', 'openai::thr_1', '--count', '1', '--json'], {
        env,
        stdout: line => eventLines.push(line),
      })
      expect(eventLines).toHaveLength(1)
      expect(JSON.parse(eventLines[0]!)).toMatchObject({
        contract: 'cordisx.control-plane.task-event/v1',
        type: 'task.snapshot',
        taskId: 'openai::thr_1',
      })
    } finally {
      await ownerCp.close()
    }
  })
})
