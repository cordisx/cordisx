import { describe, expect, it, vi } from 'vitest'
import { managerRouteSource } from '../packages/cli/src/cli/manager-route-source.js'
import {
  createReviewedWebContinuation,
  webContinuationAccess,
} from '../packages/cli/src/cli/service-reviewed-continuation.js'
import { ServiceRendererRuntimeGrants } from '../packages/cli/src/cli/service-renderer-runtime-grants.js'
import { ownerTaskPolicy, parseServiceTaskRequest } from '../packages/cli/src/cli/service-renderer-task-operations.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V13 } from '../packages/cli/src/runtime-exact-request-permissions.js'
import { normalizePlatformContinuationReview } from '../packages/cli/src/platform-continuation-review.js'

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
