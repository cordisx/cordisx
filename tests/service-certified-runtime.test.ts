import { afterEach, expect, it, vi } from 'vitest'
import { createServiceRendererModels } from '../packages/cli/src/cli/service-renderer-models.js'
import { createServiceRendererTasks } from '../packages/cli/src/cli/service-renderer-tasks.js'
import { ServiceRendererRuntimeGrants } from '../packages/cli/src/cli/service-renderer-runtime-grants.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V4 } from '../packages/cli/src/permission-contracts.js'
import { withDeclaredRuntimeAskPolicies } from '../packages/cli/src/cli/permission-decision-history.js'
import { exactCertification } from './suites/plugin-lifecycle.fixtures.js'

afterEach(() => vi.useRealTimers())

it.each(['models', 'tasks'] as const)(
  'service checks exact certification itself for %s and fails closed on revocation',
  async kind => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-09-01T00:00:00Z'))
    const digest = `sha256:${'a'.repeat(64)}` as const
    const source = 'https://plugins.example/certified'
    const ownerIdentity = { id: 'demo', source }
    const identity = { id: 'demo', source: `https://renderer.cordisx.invalid/plugin/${'b'.repeat(64)}` }
    const artifact = { version: '1.0.0', integrity: digest }
    const capability = kind === 'models' ? 'models.read' : 'tasks.catalog.read'
    const staged = {
      digest,
      artifactIntegrity: digest,
      identitySource: source,
      manifest: {
        id: 'demo',
        version: artifact.version,
        runtimeManifest: {
          $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V4,
          schemaVersion: 4,
          id: 'demo',
          services: [],
          capabilities: [{ name: capability, required: false, scope: { providers: ['codex'] } }],
        },
      },
    }
    const controller = new AbortController()
    const context = {
      rendererId: 'c'.repeat(64),
      profileId: 'work',
      ownerGeneration: 'runtime-1',
      signal: controller.signal,
      admitted: true,
    }
    const evidence = { identity, ownerIdentity, moduleGeneration: 'graph-1', digest, artifact }
    let policies: ReturnType<typeof withDeclaredRuntimeAskPolicies> = []
    const bootstrap = {
      permissionAccess: {
        evidence: () => evidence,
        isCurrentEvidence: () => true,
        snapshot: () => policies,
        runtimeOnceGrants: new ServiceRendererRuntimeGrants(),
      },
    }
    const token = 'd'.repeat(64)
    const documents = {
      principal: () => ({
        kind: 'active',
        identity,
        ownerIdentity,
        moduleGeneration: 'graph-1',
        isCurrent: () => true,
      }),
    }
    let active = true
    let lookups = 0
    let revokeOnSecondRead = false
    const lookup = async (input: Parameters<typeof exactCertification>[0]) => {
      lookups++
      if (revokeOnSecondRead && lookups > 1) active = false
      return active ? exactCertification(input) : undefined
    }
    const common = {
      homeDir: '/unused',
      profileId: 'work',
      bootstrap: bootstrap as never,
      documents: documents as never,
      loadPackage: (async () => staged) as never,
      certifiedPermissionForArtifact: lookup,
    }
    const endpoint = kind === 'models'
      ? createServiceRendererModels({ ...common, catalog: async () => [] })
      : createServiceRendererTasks({
        ...common,
        platform: {
          listTasks: async () => ({
            ok: true,
            value: {
              contract: 'cordisx.platform-session-page/v1',
              schemaVersion: 1,
              query: {},
              snapshotId: 'x',
              sessions: [],
            },
          }),
        } as never,
      })
    const request = (requestId: string) =>
      JSON.stringify({
        version: 1,
        requestId,
        token,
        authorizationRequestId: 'unreviewed',
        ...(kind === 'tasks' ? { input: {} } : {}),
      })
    expect(await endpoint.prepare(request('ok'), context).dispatch()).toMatchObject({ value: { ok: true } })
    const policy = withDeclaredRuntimeAskPolicies([], 'work', ownerIdentity, staged.manifest.runtimeManifest as never)
      .find(item => item.key.capability === capability)!
    policies = [{ ...policy, policy: 'deny-persistent' }]
    expect(await endpoint.prepare(request('denied'), context).dispatch()).toMatchObject({ value: { ok: false } })
    policies = []
    lookups = 0
    revokeOnSecondRead = true
    expect(await endpoint.prepare(request('revoked'), context).dispatch()).toMatchObject({ value: { ok: false } })
    controller.abort()
  },
)
