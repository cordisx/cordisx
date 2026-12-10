import { describe, expect, it, vi } from 'vitest'
import { managerRouteSource } from '../packages/cli/src/cli/manager-route-source.js'
import { createServiceRendererTasks } from '../packages/cli/src/cli/service-renderer-tasks.js'
import {
  createReviewedWebContinuation,
  webContinuationAccess,
} from '../packages/cli/src/cli/service-reviewed-continuation.js'
import { ServiceRendererRuntimeGrants } from '../packages/cli/src/cli/service-renderer-runtime-grants.js'
import { ownerTaskPolicy, parseServiceTaskRequest } from '../packages/cli/src/cli/service-renderer-task-operations.js'
import { platformObservation } from '../packages/cli/src/platform-observation.js'
import {
  CORDISX_PLATFORM_CONTINUATION_DISCLOSURE_CONTRACT_V1,
  CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1,
  CORDISX_PLATFORM_CONTINUATION_REQUEST_CONTRACT_V1,
  CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
} from '../packages/cli/src/platform-continuation.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V13 } from '../packages/cli/src/runtime-exact-request-permissions.js'
import { normalizePlatformContinuationReview } from '../packages/cli/src/platform-continuation-review.js'
import { ownerContinuation } from '../packages/cli/src/renderer/platform/owner-continuation.js'

function fixture() {
  const id = 'demo',
    ownerIdentity = { id, source: 'https://example.test/plugin' },
    integrity = 'sha256:' + 'a'.repeat(64),
    moduleGeneration = 'generation-1'
  const source = { providerId: 'codex', remoteSessionId: 'exact-source' },
    target = { providerId: 'acp-claude-code-test', modelId: 'model' },
    selection = { source, target }
  const manifest = {
    $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V13,
    schemaVersion: 13,
    id,
    services: [],
    capabilities: ['tasks.content.read', 'tasks.create', 'tasks.control'].map(name => ({
      name,
      required: false,
      scope: { runtime: 'exact-request' },
    })),
  }
  const evidence = {
    ownerIdentity,
    identity: { id, source: 'alias' },
    artifact: { version: '1.0.0', integrity },
    digest: integrity,
    moduleGeneration,
  }
  const controller = new AbortController(),
    context = {
      signal: controller.signal,
      admitted: true,
      ownerGeneration: 'owner',
      rendererId: 'renderer',
      profileId: 'default',
    }
  const grants = new ServiceRendererRuntimeGrants()
  const record = (op: string, fields: Record<string, unknown>) =>
    ownerTaskPolicy({
      manifest,
      profileId: context.profileId,
      identity: ownerIdentity,
      request: parseServiceTaskRequest(op, fields),
    })
  const sourcePolicy = record('read', { session: source })
  let policies: ReturnType<typeof record>[] = []
  const start = vi.fn(async () => ({ ok: false, error: { code: 'adapter-unavailable', message: 'test' } }))
  const config = {
    profileId: context.profileId,
    homeDir: 'fixture',
    bootstrap: {
      permissionAccess: {
        evidence: () => evidence,
        isCurrentEvidence: () => !controller.signal.aborted,
        snapshot: () => policies,
        runtimeOnceGrants: grants,
      },
    } as never,
    platform: { webContinuation: { start } as never },
    loadPackage: (async () => ({
      digest: integrity,
      artifactIntegrity: integrity,
      identitySource: ownerIdentity.source,
      manifest: { id, version: '1.0.0', runtimeManifest: manifest },
    })) as never,
  }
  const action = normalizePlatformContinuationReview({
    kind: 'start-session-continuation-v1',
    pluginId: id,
    sourceLocator: managerRouteSource(context.profileId, id, ownerIdentity.source),
    artifactIntegrity: integrity,
    moduleGeneration,
    request: {
      contract: 'cordisx.platform-continuation-request/v1',
      operationId: 'op',
      disclosureDigest: 'b'.repeat(64),
      mode: 'linked',
      historyCategories: ['user-text'],
      ...selection,
    },
  })
  return {
    controller,
    context,
    config,
    record,
    sourcePolicy,
    action,
    evidence,
    manifest,
    selection,
    grants,
    start,
    setPolicies: (p: typeof policies) => {
      policies = p
    },
  }
}
describe('reviewed Web continuation principal and exact policy lifecycle', () => {
  it('uses the current owner-verified development build for continuation without weakening identity checks', async () => {
    const f = fixture()
    const loadPackage = vi.fn(async () => {
      throw new Error('development build is not a staged package')
    })
    f.config.loadPackage = loadPackage as never
    const build = {
      identitySource: f.evidence.ownerIdentity.source,
      digest: f.evidence.digest,
      id: 'demo',
      version: f.evidence.artifact.version,
      manifest: f.manifest,
    }
    const permission = (f.config.bootstrap as any).permissionAccess
    const development = {
      owner: { acceptsContext: () => true, isCurrent: () => true },
      candidate: { build, generation: f.evidence.moduleGeneration },
      dataSource: 'https://example.test/installed',
    }
    permission.evidence = () => ({ ...f.evidence, development })
    const access = await webContinuationAccess(f.config, f.context, 'demo', f.selection, { reviewed: f.action })
    expect(await access.allowsTarget('/fixture')).toBe(true)
    expect(loadPackage).not.toHaveBeenCalled()
    f.setPolicies([{
      ...f.sourcePolicy,
      key: { ...f.sourcePolicy.key, identity: { ...f.sourcePolicy.key.identity, source: development.dataSource } },
      policy: 'deny-persistent',
    }])
    await expect(webContinuationAccess(f.config, f.context, 'demo', f.selection, { reviewed: f.action })).rejects
      .toThrow('CONTINUATION_SOURCE_READ_GRANT')
    f.setPolicies([])
    permission.evidence = () => ({
      ...f.evidence,
      development: {
        ...development,
        candidate: { ...development.candidate, build: { ...build, identitySource: 'other' } },
      },
    })
    await expect(webContinuationAccess(f.config, f.context, 'demo', f.selection, { reviewed: f.action }))
      .rejects.toThrow('CONTINUATION_ARTIFACT_CHANGED')
  })
  it('requires a real source-read grant before inspecting history; one use cannot be replayed', async () => {
    const f = fixture()
    const preview = () => webContinuationAccess(f.config, f.context, 'demo', f.selection, { readGrant: 'read-1' })
    await expect(preview()).rejects.toThrow('SOURCE_READ')
    f.grants.issue(f.context, {
      requestId: 'read-1',
      record: f.sourcePolicy,
      moduleGeneration: f.action.moduleGeneration,
      current: () => true,
    })
    const access = await preview()
    expect(await access.allowsTarget('/fixture')).toBe(true)
    await expect(preview()).rejects.toThrow('SOURCE_READ')
    const unrelated = f.record('read', { session: { providerId: 'codex', remoteSessionId: 'other' } })
    f.grants.invalidateForPolicyMutation([unrelated])
    expect(access.current()).toBe(true)
    f.grants.invalidateForPolicyMutation([{ ...f.sourcePolicy, policy: 'deny-persistent' }])
    f.setPolicies([])
    expect(access.current()).toBe(false)
  })
  it('rejects a captured action for another artifact, source locator, generation, or inactive renderer', async () => {
    const f = fixture(), run = createReviewedWebContinuation(f.config)
    for (
      const change of [{ artifactIntegrity: 'sha256:' + '1'.repeat(64) }, { sourceLocator: '1'.repeat(64) }, {
        moduleGeneration: 'other',
      }]
    ) {
      expect(
        (await run(normalizePlatformContinuationReview({ ...f.action, ...change }), f.context, () => true))
          .continuationResult.ok,
      ).toBe(false)
    }
    expect(f.start).not.toHaveBeenCalled()
    await run(f.action, f.context, () => true)
    expect(f.start).toHaveBeenCalledOnce()
    f.controller.abort()
    await run(f.action, f.context, () => true)
    expect(f.start).toHaveBeenCalledOnce()
  })
  it('requires exact declarations and honors both source and destination denies for a reviewed start', async () => {
    const f = fixture()
    const target = f.record('create', { model: f.selection.target, cwd: '/fixture' })
    f.setPolicies([{ ...target, policy: 'deny-persistent' }])
    const access = await webContinuationAccess(f.config, f.context, 'demo', f.selection, { reviewed: f.action })
    expect(await access.allowsTarget('/fixture')).toBe(false)
    f.setPolicies([{ ...f.sourcePolicy, policy: 'deny-persistent' }])
    await expect(webContinuationAccess(f.config, f.context, 'demo', f.selection, { reviewed: f.action })).rejects
      .toThrow()
    f.setPolicies([{
      ...f.record('control-task', { session: f.selection.source, action: 'continue' }),
      policy: 'deny-persistent',
    }])
    await expect(webContinuationAccess(f.config, f.context, 'demo', f.selection, { reviewed: f.action })).rejects
      .toThrow()
  })
})

describe('automatic continuation without review dialog', () => {
  it('executes linked continuation directly from preview receipt without a review presenter and fails closed on mismatch or post-dispatch error', async () => {
    const source = { providerId: 'codex', remoteSessionId: 'src-1' }
    const target = { providerId: 'acp-claude-code-test', modelId: 'claude-sonnet-4' }
    const digest = 'd'.repeat(64)
    const owner = {
      pluginId: 'demo',
      sourceLocator: 'a'.repeat(64),
      moduleGeneration: 'gen-1',
      artifactIntegrity: ('sha256:' + 'e'.repeat(64)) as `sha256:${string}`,
    }
    const disclosure = {
      contract: CORDISX_PLATFORM_CONTINUATION_DISCLOSURE_CONTRACT_V1,
      source,
      target,
      destination: {
        runtimeId: 'claude-code',
        runtimeLabel: 'Claude Code',
        serviceId: 'svc',
        serviceLabel: 'Service',
      },
      logicalConversationId: 'conv-1',
      expectedRevision: 0,
      mode: 'linked' as const,
      historyCategories: ['user-text', 'assistant-text'] as const,
      omitted: ['attachment'] as const,
      handoff: 'none' as const,
      targetProviderMayReceive: true as const,
      disclosureDigest: digest,
    }
    let live = true
    const controller = new AbortController()
    const start = vi.fn(async () => ({
      ok: true as const,
      value: {
        contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
        state: 'applied' as const,
        operationId: 'op-auto-1',
        destination: { providerId: target.providerId, remoteSessionId: 'dest-1' },
      },
    }))
    const api = ownerContinuation({
      pluginId: owner.pluginId,
      generation: owner.moduleGeneration,
      current: () => live,
      signal: controller.signal,
      read: vi.fn(async () => ({ ok: true as const, value: { owner, disclosure } as never })),
      start,
    })

    const previewed = await api.preview({
      contract: CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1,
      source,
      target,
      mode: 'linked',
    })
    expect(previewed).toEqual({ ok: true, value: disclosure })

    // Mismatched digest, target, or undisclosed history category must fail closed without dispatching.
    const badDigest = await api.start({
      contract: CORDISX_PLATFORM_CONTINUATION_REQUEST_CONTRACT_V1,
      operationId: 'op-bad-digest',
      source,
      target,
      mode: 'linked',
      historyCategories: ['user-text'],
      disclosureDigest: 'f'.repeat(64),
    })
    expect(badDigest.ok).toBe(false)
    const badCategory = await api.start({
      contract: CORDISX_PLATFORM_CONTINUATION_REQUEST_CONTRACT_V1,
      operationId: 'op-bad-cat',
      source,
      target,
      mode: 'linked',
      historyCategories: ['user-text', 'tool'],
      disclosureDigest: digest,
    })
    expect(badCategory.ok).toBe(false)
    expect(start).not.toHaveBeenCalled()

    // Exact match executes directly without any ContinuationReviewDialog presenter.
    const started = await api.start({
      contract: CORDISX_PLATFORM_CONTINUATION_REQUEST_CONTRACT_V1,
      operationId: 'op-auto-1',
      source,
      target,
      mode: 'linked',
      historyCategories: ['user-text'],
      disclosureDigest: digest,
    })
    expect(start).toHaveBeenCalledOnce()
    expect(started).toEqual({
      ok: true,
      value: {
        contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
        state: 'applied',
        operationId: 'op-auto-1',
        destination: { providerId: target.providerId, remoteSessionId: 'dest-1' },
      },
    })

    // Receipt is single-use: replaying the same digest fails closed without calling start again.
    const replay = await api.start({
      contract: CORDISX_PLATFORM_CONTINUATION_REQUEST_CONTRACT_V1,
      operationId: 'op-auto-2',
      source,
      target,
      mode: 'linked',
      historyCategories: ['user-text'],
      disclosureDigest: digest,
    })
    expect(replay.ok).toBe(false)
    expect(start).toHaveBeenCalledOnce()

    // Post-dispatch transport failure or thrown error transitions to reconcile-only `unknown`.
    await api.preview({
      contract: CORDISX_PLATFORM_CONTINUATION_PREVIEW_REQUEST_CONTRACT_V1,
      source,
      target,
      mode: 'linked',
    })
    start.mockResolvedValueOnce({
      ok: false,
      error: { code: 'adapter-failure', message: 'timeout', retryable: false },
    } as never)
    const uncertain = await api.start({
      contract: CORDISX_PLATFORM_CONTINUATION_REQUEST_CONTRACT_V1,
      operationId: 'op-uncertain',
      source,
      target,
      mode: 'linked',
      historyCategories: ['user-text'],
      disclosureDigest: digest,
    })
    expect(uncertain).toEqual({
      ok: true,
      value: {
        contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
        state: 'unknown',
        operationId: 'op-uncertain',
      },
    })
    live = false
  })

  it('routes continuation-start through service-renderer-tasks as a write and enforces Host principal and policy checks', async () => {
    expect(platformObservation('platform-tasks', 'continuation-start')).toBe(false)
    const f = fixture()
    const token = '1'.repeat(64)
    const destination = { providerId: f.selection.target.providerId, remoteSessionId: 'dest-99' }
    f.start.mockResolvedValue({
      ok: true,
      value: {
        contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
        state: 'applied',
        operationId: f.action.request.operationId,
        destination,
      },
    } as never)
    let principalCurrent = true
    const channel = createServiceRendererTasks({
      ...f.config,
      documents: {
        principal: () => ({
          kind: 'active' as const,
          identity: f.evidence.identity,
          ownerIdentity: f.evidence.ownerIdentity,
          moduleGeneration: f.evidence.moduleGeneration,
          isCurrent: () => principalCurrent,
        }),
      } as never,
      platform: f.config.platform as never,
    })

    const envelope = (input: unknown) =>
      JSON.stringify({
        version: 1,
        requestId: 'req-1',
        token,
        authorizationRequestId: 'auth-1',
        operation: 'continuation-start',
        input,
      })

    // Valid action prepares as a write with idle mutation fence and executes on Host.
    const prepared = channel.prepare(envelope(f.action), f.context)
    expect(prepared.mode).toBe('write')
    expect(prepared.requiresIdleMutationFence).toBe(true)
    const applied = await prepared.dispatch()
    expect(applied).toEqual({
      requestId: 'req-1',
      ok: true,
      value: {
        ok: true,
        value: {
          contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
          state: 'applied',
          operationId: f.action.request.operationId,
          destination,
        },
      },
    })
    expect(f.start).toHaveBeenCalledOnce()

    // Invalid payload, unadmitted renderer, or mismatched pluginId/generation fail closed at prepare().
    expect(() => channel.prepare(envelope({ invalid: true }), f.context)).toThrow()
    expect(() => channel.prepare(envelope(f.action), { ...f.context, admitted: false })).toThrow()
    expect(() => channel.prepare(envelope({ ...f.action, moduleGeneration: 'other-gen' }), f.context)).toThrow()

    // Tampered sourceLocator or artifactIntegrity fail closed without invoking service.start.
    const badLocator = await channel.prepare(
      envelope({ ...f.action, sourceLocator: '2'.repeat(64) }),
      f.context,
    ).dispatch()
    expect((badLocator as { value: { ok: boolean } }).value.ok).toBe(false)
    expect(f.start).toHaveBeenCalledOnce()

    // Denied source-read policy fails closed without invoking service.start.
    f.setPolicies([{ ...f.sourcePolicy, policy: 'deny-persistent' }])
    const denied = await channel.prepare(envelope(f.action), f.context).dispatch()
    expect((denied as { value: { ok: boolean; error: { code: string } } }).value).toMatchObject({
      ok: false,
      error: { code: 'permission-denied' },
    })
    expect(f.start).toHaveBeenCalledOnce()

    // Post-dispatch throw settles as fail-closed `unknown`.
    f.setPolicies([])
    f.start.mockRejectedValueOnce(new Error('worker crashed'))
    const crashed = await channel.prepare(envelope(f.action), f.context).dispatch()
    expect(crashed).toEqual({
      requestId: 'req-1',
      ok: true,
      value: {
        ok: true,
        value: {
          contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
          state: 'unknown',
          operationId: f.action.request.operationId,
        },
      },
    })
    principalCurrent = false
  })
})
