import { expect, it, vi } from 'vitest'
import { createServiceRendererTasks } from '../packages/cli/src/cli/service-renderer-tasks.js'
import {
  executeServiceTaskRequest,
  ownerTaskPolicy,
  parseServiceTaskRequest,
} from '../packages/cli/src/cli/service-renderer-task-operations.js'
import { ServiceRendererRuntimeGrants } from '../packages/cli/src/cli/service-renderer-runtime-grants.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V13 } from '../packages/cli/src/runtime-exact-request-permissions.js'

it('filters runtime targets by the existing models.read provider scope', async () => {
  const target = (providerId: string) => ({
    runtimeId: 'codex',
    runtimeLabel: 'Codex',
    serviceId: providerId,
    serviceLabel: providerId,
    model: {
      contract: 'cordisx.platform-model/v1',
      schemaVersion: 1,
      hostId: 'local',
      label: 'Model',
      ref: { providerId, modelId: 'model' },
    },
  })
  const markEffect = vi.fn()
  const request = parseServiceTaskRequest('runtime-targets', {})
  expect(request.capability).toBe('models.read')
  expect(() => parseServiceTaskRequest('runtime-targets', { providerId: 'other' })).toThrow()
  const result = await executeServiceTaskRequest({
    request,
    scope: { providers: ['allowed'] },
    platform: {
      listRuntimeTargets: async () => ({
        ok: true,
        value: {
          contract: 'cordisx.platform-runtime-catalog/v1',
          schemaVersion: 1,
          targets: [target('allowed'), target('denied')],
        },
      }),
    } as never,
    current: () => true,
    markEffect,
  })
  expect(result).toMatchObject({ ok: true, value: { targets: [{ serviceId: 'allowed' }] } })
  expect(markEffect).not.toHaveBeenCalled()
})

it('rejects ambiguous catalogs and revoked authority rather than exposing a result', async () => {
  const target = {
    runtimeId: 'codex',
    runtimeLabel: 'Codex',
    serviceId: 'allowed',
    serviceLabel: 'Allowed',
    model: {
      contract: 'cordisx.platform-model/v1',
      schemaVersion: 1,
      hostId: 'local',
      label: 'Model',
      ref: { providerId: 'allowed', modelId: 'model' },
    },
  }
  const request = parseServiceTaskRequest('runtime-targets', {})
  const catalog = { contract: 'cordisx.platform-runtime-catalog/v1', schemaVersion: 1, targets: [target] }
  const run = (value: unknown, current: () => boolean) =>
    executeServiceTaskRequest({
      request,
      scope: {},
      platform: { listRuntimeTargets: async () => ({ ok: true, value }) } as never,
      current,
      markEffect: vi.fn(),
    })
  expect(await run({ ...catalog, targets: [target, { ...target, runtimeId: 'agy' }] }, () => true))
    .toMatchObject({ ok: false })
  let checks = 0
  expect(await run(catalog, () => ++checks === 1)).toMatchObject({ ok: false })
})

it('binds task reads and dispatches to the exact approved target and does not replay writes', async () => {
  const token = 'd'.repeat(64)
  const digest = `sha256:${'c'.repeat(64)}` as const
  const identity = { id: 'demo', source: `https://renderer.cordisx.invalid/plugin/${'b'.repeat(64)}` }
  const ownerIdentity = { id: 'demo', source: 'https://example.test/plugin' }
  const artifact = { version: '1.0.0', integrity: digest }
  const manifest = {
    $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V13,
    schemaVersion: 13,
    id: 'demo',
    services: [],
    capabilities: ['tasks.content.read', 'tasks.create', 'tasks.control', 'turns.submit', 'turns.control'].map(
      name => ({
        name,
        required: false,
        scope: { runtime: 'exact-request' },
      }),
    ),
  }
  const staged = {
    digest,
    artifactIntegrity: digest,
    identitySource: ownerIdentity.source,
    manifest: { id: 'demo', version: artifact.version, runtimeManifest: manifest },
  }
  const controller = new AbortController()
  const context = {
    rendererId: 'a'.repeat(64),
    profileId: 'default',
    ownerGeneration: 'owner-1',
    signal: controller.signal,
    admitted: true,
  }
  const evidence = { identity, ownerIdentity, moduleGeneration: 'graph-1', digest, artifact }
  const grants = new ServiceRendererRuntimeGrants()
  const bootstrap = {
    permissionAccess: {
      evidence: () => evidence,
      isCurrentEvidence: () => true,
      snapshot: () => [],
      runtimeOnceGrants: grants,
    },
  }
  const ref = { providerId: 'codex', remoteSessionId: 'session-1' }
  const summary = { ref, cwd: '/allowed/project', model: { providerId: 'codex', modelId: 'model-1' } }
  const createTask = vi.fn(async () => ({ ok: true as const, value: summary }))
  const submitTurn = vi.fn(async () => ({ ok: true as const, value: { session: ref, turnId: 'turn-1' } }))
  const controlTurn = vi.fn(async () => ({
    ok: true as const,
    value: { action: 'interrupt', session: ref, turnId: 'turn-1' },
  }))
  const controlTask = vi.fn(async () => ({
    ok: true as const,
    value: { action: 'archive' as const, session: { ...summary, state: 'archived' as const } },
  }))
  const adapter = {
    listModels: async () => ({ ok: true, value: { models: [{ ref: summary.model }] } }),
    readTask: async () => ({ ok: true, value: { ...summary, turns: [{ id: 'turn-previous' }] } }),
    createTask,
    controlTask,
    submitTurn,
    controlTurn,
  }
  const platform = {
    withExactProviderGeneration: async (_id: string, operation: (adapter: unknown) => unknown) =>
      await operation(adapter),
  }
  const tasks = createServiceRendererTasks({
    homeDir: '/unused',
    profileId: 'default',
    bootstrap: bootstrap as never,
    documents: {
      principal: (_context: unknown, candidate: string) => {
        if (candidate !== token) throw new Error('invalid token')
        return { kind: 'active', identity, ownerIdentity, moduleGeneration: 'graph-1', isCurrent: () => true }
      },
    } as never,
    platform: platform as never,
    loadPackage: (async () => staged) as never,
  })
  const approve = (requestId: string, operation: string, input: unknown) =>
    grants.issue(context, {
      requestId,
      moduleGeneration: 'graph-1',
      current: () => true,
      record: ownerTaskPolicy({
        request: parseServiceTaskRequest(operation, input),
        manifest,
        identity: ownerIdentity,
        profileId: 'default',
      }),
    })
  const run = async (requestId: string, operation: string, input: unknown) =>
    await tasks.prepare(
      JSON.stringify({
        version: 1,
        requestId: `call-${requestId}`,
        authorizationRequestId: requestId,
        token,
        operation,
        input,
      }),
      context,
    ).dispatch()
  try {
    approve('read-1', 'read', { session: ref })
    expect(await run('read-1', 'read', { session: { ...ref, remoteSessionId: 'other' } }))
      .toMatchObject({ value: { ok: false } })
    approve('read-2', 'read', { session: ref })
    expect(await run('read-2', 'read', { session: ref })).toMatchObject({
      value: { ok: true, value: { ref, turns: [{ id: 'turn-previous' }] } },
    })
    expect(await run('read-2', 'read', { session: ref })).toMatchObject({ value: { ok: false } })
    const create = { model: summary.model, cwd: '/allowed/project', initialMessage: 'hello' }
    approve('create-1', 'create', create)
    expect(await run('create-1', 'create', create)).toMatchObject({
      value: {
        ok: true,
        value: {
          status: 'created',
          session: { ref },
          initialTurn: { turnId: 'turn-1' },
        },
      },
    })
    expect(createTask).toHaveBeenCalledTimes(1)
    expect(submitTurn).toHaveBeenCalledTimes(1)
    expect(await run('create-1', 'create', create)).toMatchObject({ value: { ok: false } })
    const turn = { session: ref, message: 'continue' }
    approve('submit-1', 'submit', turn)
    expect(await run('submit-1', 'submit', turn)).toMatchObject({ value: { ok: true, value: { turnId: 'turn-1' } } })
    expect(submitTurn).toHaveBeenCalledTimes(2)
    expect(await run('submit-1', 'submit', turn)).toMatchObject({ value: { ok: false } })
    const stop = { session: ref, action: 'interrupt', turnId: 'turn-1' }
    approve('stop-1', 'control-turn', stop)
    expect(await run('stop-1', 'control-turn', stop)).toMatchObject({
      value: { ok: true, value: { action: 'interrupt' } },
    })
    expect(controlTurn).toHaveBeenCalledOnce()
    expect(await run('stop-1', 'control-turn', stop)).toMatchObject({ value: { ok: false } })
    const archive = { session: ref, action: 'archive' }
    approve('archive-1', 'control-task', archive)
    expect(await run('archive-1', 'control-task', archive)).toMatchObject({
      value: { ok: true, value: { action: 'archive', session: { ref } } },
    })
    expect(await run('archive-1', 'control-task', archive)).toMatchObject({ value: { ok: false } })
    expect(controlTask).toHaveBeenCalledOnce()
    approve('archive-2', 'control-task', archive)
    expect(await run('archive-2', 'control-task', { ...archive, session: { ...ref, remoteSessionId: 'other' } }))
      .toMatchObject({ value: { ok: false } })
    expect(controlTask).toHaveBeenCalledOnce()
    createTask.mockImplementationOnce(async () => {
      throw new Error('connection lost after dispatch')
    })
    approve('create-unknown', 'create', create)
    expect(await run('create-unknown', 'create', create)).toMatchObject({
      value: {
        ok: false,
        error: {
          code: 'adapter-failure',
          retryable: false,
        },
      },
    })
  } finally {
    controller.abort()
  }
})

it.each(['continue', 'fork', 'archive', 'restore', 'delete'] as const)(
  'checks the service result for an authorized %s action',
  async action => {
    const ref = { providerId: 'codex', remoteSessionId: 'session-1' }
    const summary = { ref, cwd: '/workspace', model: { providerId: 'codex', modelId: 'model-1' }, turns: [] }
    const outcome = action === 'delete'
      ? { action, session: ref, deleted: true }
      : { action, session: { ...summary, ref: action === 'fork' ? { ...ref, remoteSessionId: 'fork-1' } : ref } }
    const controlTask = vi.fn(async () => ({ ok: true, value: outcome }))
    const markEffect = vi.fn()
    const request = parseServiceTaskRequest('control-task', { action, session: ref })
    const result = await executeServiceTaskRequest({
      request,
      scope: { sessions: [ref] },
      platform: { readTask: async () => ({ ok: true, value: summary }), controlTask } as never,
      current: () => true,
      markEffect,
    })
    expect(result).toMatchObject({ ok: true, value: { action } })
    expect(markEffect).toHaveBeenCalledOnce()
    expect(controlTask).toHaveBeenCalledOnce()
  },
)

it('reports an unconfirmed task control result when its provider drifts after dispatch', async () => {
  const ref = { providerId: 'codex', remoteSessionId: 'session-1' }
  const summary = { ref, cwd: '/workspace', model: { providerId: 'codex', modelId: 'model-1' }, turns: [] }
  const result = await executeServiceTaskRequest({
    request: parseServiceTaskRequest('control-task', { action: 'fork', session: ref }),
    scope: { sessions: [ref] },
    platform: {
      readTask: async () => ({ ok: true, value: summary }),
      controlTask: async () => ({
        ok: true,
        value: { action: 'fork', session: { ...summary, model: { providerId: 'other', modelId: 'model-1' } } },
      }),
    } as never,
    current: () => true,
    markEffect: () => {},
  })
  expect(result).toMatchObject({ ok: false, error: { code: 'adapter-failure', retryable: false } })
})
