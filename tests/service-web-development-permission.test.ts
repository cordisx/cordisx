import { createHash } from 'node:crypto'
import { appendFile, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { startPluginGenerationArtifactServer } from '../packages/cli/src/launcher/plugin-generation-artifact-server.js'
import { WebDevelopmentGeneration } from '../packages/cli/src/launcher/web-development-generation.js'
import { captureWebDevelopmentRuntime } from '../packages/cli/src/cli/service-web-development-permission.js'
import { ServiceRendererIdentityProjection } from '../packages/cli/src/cli/service-renderer-identity.js'
import { ServiceRendererDevelopmentPlugin } from '../packages/cli/src/cli/service-renderer-development-plugin.js'
import { ServiceRendererDocuments } from '../packages/cli/src/cli/service-renderer-documents.js'
import { ServiceRendererPermissionAccess } from '../packages/cli/src/cli/service-renderer-permission-access.js'
import { OwnerDocumentStore } from '../packages/cli/src/launcher/owner-document-store.js'
import { createServiceRendererTasks } from '../packages/cli/src/cli/service-renderer-tasks.js'
import type {
  ServiceRendererBootstrapEntry,
  ServiceRendererSnapshot,
} from '../packages/cli/src/cli/service-renderer-bootstrap-state.js'
import { ownerTaskPolicy, parseServiceTaskRequest } from '../packages/cli/src/cli/service-renderer-task-operations.js'
import type { CordisXPersistedPermissionPolicyRecord } from '../packages/cli/src/permission-persistence.js'

it('binds declared development scope to the live owner generation and respects an explicit denial', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-web-development-policy-'))
  const fixture = path.resolve('examples/plugins/permission-v2-smoke')
  const runtime = JSON.parse(await readFile(path.join(fixture, 'runtime.json'), 'utf8'))
  runtime.$schema =
    'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/plugin-manifest.v8.schema.json'
  runtime.schemaVersion = 8
  const runtimeText = JSON.stringify(runtime)
  const descriptor = {
    $schema: 'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/plugin-package.v8.schema.json',
    schemaVersion: 8,
    id: runtime.id,
    dependencies: [],
    runtimeManifest: {
      path: './runtime.json',
      schema: runtime.$schema,
      digest: `sha256:${createHash('sha256').update(runtimeText).digest('hex')}`,
    },
  }
  await writeFile(path.join(root, 'cordisx-package.json'), JSON.stringify(descriptor))
  await writeFile(path.join(root, 'runtime.json'), runtimeText)
  await writeFile(path.join(root, 'package.json'), '{"name":"web-development-fixture","version":"1.0.0"}')
  await writeFile(path.join(root, 'index.ts'), 'export default { name: "fixture", apply() {} }')
  const graphRoot = await mkdtemp(path.join(os.tmpdir(), 'cordisx-web-development-graphs-'))
  const server = await startPluginGenerationArtifactServer()
  let notifyChange: () => void = () => undefined
  const changed = new Promise<void>(resolve => {
    notifyChange = resolve
  })
  const owner = new WebDevelopmentGeneration({
    pluginId: 'permission-v2-smoke',
    profileId: 'test',
    ownerGeneration: 'owner',
    entry: path.join(root, 'index.ts'),
    graphRoot,
    server,
    isOwnerCurrent: () => true,
    onSourceChanged: notifyChange,
  })
  try {
    const candidate = await owner.prepare()
    owner.publish(candidate)
    const context = {
      profileId: 'test',
      rendererId: 'test-renderer',
      ownerGeneration: 'owner',
      admitted: true,
      signal: new AbortController().signal,
    }
    const principal = {
      pluginId: candidate.build.id,
      source: candidate.build.identitySource,
      moduleGeneration: candidate.generation,
    }
    const projection = new ServiceRendererIdentityProjection({ homeDir: root, context, isCurrent: () => true })
    const alias = projection.issueDevelopment(context, owner, candidate)
    expect(alias).toMatch(/^file:\/\/\/cordisx-local-dev\//)
    expect(alias).not.toContain(root)
    expect(projection.resolve(context, alias, principal.pluginId).source).toBe(principal.source)
    const lease = await owner.leaseFor(candidate)
    const plugin = new ServiceRendererDevelopmentPlugin({
      homeDir: root,
      owner,
      candidate,
      lease,
      dataSource: 'https://example.invalid/original',
      config: {},
      current: () => true,
    })
    const baseUrl = `http://127.0.0.1:45678/api/renderer/graphs/${'a'.repeat(64)}/`
    const projected = await plugin.project(
      context,
      {
        leaseId: 'b'.repeat(64),
        pluginId: principal.pluginId,
        moduleGeneration: principal.moduleGeneration,
        baseUrl,
        entryUrl: `${baseUrl}${lease.entryUrl.slice(lease.baseUrl.length)}`,
        initialStyleUrls: lease.initialStyleUrls.map(url => `${baseUrl}${url.slice(lease.baseUrl.length)}`),
      },
      'http://127.0.0.1:45678',
      [],
    )
    expect(projected.plugin.development?.origin).toBe('local-dev')
    // The entry is consumed privately by the owner bundle builder. Public
    // source identity and development metadata must never contain that path.
    expect(projected.plugin.entry).toBe(path.join(root, 'index.ts'))
    expect(JSON.stringify({ ...projected.plugin, entry: undefined })).not.toContain(root)
    expect(plugin.binding(context).original.source).toBe(principal.source)
    const snapshot = { active: { plugins: [] }, registryEpoch: 1 } as unknown as ServiceRendererSnapshot
    const entry = {
      snapshot,
      bootstrapConfirmed: true,
      identity: projection,
      identityContext: context,
      identityAliases: new Map(),
      leases: [lease],
      developmentPlugin: plugin,
      developmentDataSource: 'https://example.invalid/original',
    } as unknown as ServiceRendererBootstrapEntry
    const entries = new Map([[context.rendererId, entry]])
    const certificationEntry = {
      ...entry,
      peer: { identity: { rendererId: context.rendererId } },
      policies: [],
      identityAliases: new Map([[principal.pluginId, alias], ['other-plugin', 'other-alias']]),
    } as unknown as ServiceRendererBootstrapEntry
    const certification = new ServiceRendererPermissionAccess(
      {
        profileId: context.profileId,
        generation: context.ownerGeneration,
        entries: new Map([[context.rendererId, certificationEntry]]),
        current: () => true,
      } as unknown as ConstructorParameters<typeof ServiceRendererPermissionAccess>[0],
    )
    expect(certification.certifiedCandidateIds(context)).toEqual(['other-plugin'])
    const documents = new ServiceRendererDocuments({
      homeDir: root,
      profileId: context.profileId,
      generation: context.ownerGeneration,
      entries,
      current: (id, value) => entries.get(id) === value,
      snapshot: () => snapshot,
    })
    const [document] = documents.initial(context, entry)
    expect(document?.source).toBe(projected.plugin.source)
    const documentPrincipal = documents.principal(context, document!.token)
    expect(documentPrincipal.ownerIdentity.source).toBe(principal.source)
    const originalScope = {
      profileId: context.profileId,
      identity: { pluginId: principal.pluginId, source: 'https://example.invalid/original' },
    }
    const store = new OwnerDocumentStore(root)
    expect(
      (await store.replace({
        scope: originalScope,
        documentId: 'draft',
        expectedRevision: 0,
        schemaVersion: 1,
        value: { synthetic: true },
      })).status,
    ).toBe('accepted')
    const load = documents.channel().prepare(
      JSON.stringify({
        version: 1,
        requestId: 'load-1',
        token: document!.token,
        operation: 'load',
        documentId: 'draft',
      }),
      context,
    )
    expect(await load.dispatch()).toMatchObject({
      value: { status: 'loaded', snapshot: { value: { synthetic: true } } },
    })
    const request = parseServiceTaskRequest('list', { providerIds: ['codex'] })
    let policies: readonly CordisXPersistedPermissionPolicyRecord[] = []
    const input = {
      owner,
      candidate,
      context,
      principal,
      request,
      current: () => true,
      loadPolicies: async () => policies,
    }
    const allow = await captureWebDevelopmentRuntime(input)
    expect(await allow?.()).toBe(true)
    const listTasks = vi.fn(async () => ({ ok: true, value: { query: {}, sessions: [] } }))
    const runtimeEvidence = {
      identity: { id: principal.pluginId, source: projected.plugin.source },
      ownerIdentity: { id: principal.pluginId, source: principal.source },
      moduleGeneration: principal.moduleGeneration,
      digest: candidate.build.digest,
      artifact: { version: candidate.build.version, integrity: candidate.build.digest },
      development: { owner, candidate, dataSource: 'https://example.invalid/original' },
      isCurrent: () => owner.isCurrent(candidate),
    }
    const tasks = createServiceRendererTasks(
      {
        homeDir: root,
        profileId: context.profileId,
        documents: {
          principal: () => ({
            kind: 'active',
            ...runtimeEvidence,
            isCurrent: runtimeEvidence.isCurrent,
          }),
        },
        bootstrap: {
          permissionAccess: {
            evidence: () => runtimeEvidence,
            snapshot: () => policies,
            isCurrentEvidence: () => true,
            runtimeOnceGrants: { consume: () => false, consumeActivation: () => false },
          },
        },
        platform: { listTasks },
        loadPackage: async () => {
          throw Error('source graph must not load an installed archive')
        },
      } as unknown as Parameters<typeof createServiceRendererTasks>[0],
    )
    const requestPayload = JSON.stringify({
      version: 1,
      requestId: 'request-1',
      token: 'a'.repeat(64),
      authorizationRequestId: 'authorization-1',
      operation: 'list',
      input: { providerIds: ['codex'] },
    })
    expect(await tasks.prepare(requestPayload, context).dispatch()).toMatchObject({ value: { ok: true } })
    expect(listTasks).toHaveBeenCalledOnce()
    expect(await captureWebDevelopmentRuntime({ ...input, principal: { ...principal, pluginId: 'other' } }))
      .toBeUndefined()
    expect(await captureWebDevelopmentRuntime({ ...input, context: { ...context, profileId: 'other' } }))
      .toBeUndefined()
    expect(await captureWebDevelopmentRuntime({ ...input, context: { ...context, ownerGeneration: 'other' } }))
      .toBeUndefined()
    expect(
      await captureWebDevelopmentRuntime({
        ...input,
        request: parseServiceTaskRequest('list', { providerIds: ['other'] }),
      }),
    ).toBeUndefined()
    const record = ownerTaskPolicy({
      request,
      manifest: candidate.build.manifest,
      identity: { id: principal.pluginId, source: principal.source },
      profileId: context.profileId,
    })
    policies = [{ ...record, policy: 'deny-persistent' }]
    expect(projection.projectManagerPolicies(context, alias, principal.pluginId, policies)[0]?.key.identity.source)
      .toBe(alias)
    expect(await allow?.()).toBe(false)
    expect(await captureWebDevelopmentRuntime(input)).toBeUndefined()
    const oldSource = 'https://example.invalid/original'
    policies = [{
      ...record,
      key: { ...record.key, identity: { ...record.key.identity, source: oldSource } },
      policy: 'deny-persistent',
    }]
    expect(await captureWebDevelopmentRuntime({ ...input, dataSource: oldSource })).toBeUndefined()
    expect(await tasks.prepare(requestPayload, context).dispatch()).toMatchObject({ value: { ok: false } })
    expect(listTasks).toHaveBeenCalledOnce()
    const otherLease = await owner.leaseFor(candidate)
    const otherPlugin = new ServiceRendererDevelopmentPlugin({
      homeDir: root,
      owner,
      candidate,
      lease: otherLease,
      dataSource: oldSource,
      config: {},
      current: () => true,
    })
    const inherited = await otherPlugin.project(
      context,
      {
        leaseId: 'c'.repeat(64),
        pluginId: principal.pluginId,
        moduleGeneration: principal.moduleGeneration,
        baseUrl,
        entryUrl: `${baseUrl}${otherLease.entryUrl.slice(otherLease.baseUrl.length)}`,
        initialStyleUrls: otherLease.initialStyleUrls.map(url => `${baseUrl}${url.slice(otherLease.baseUrl.length)}`),
      },
      'http://127.0.0.1:45678',
      policies,
    )
    expect(inherited.policies[0]?.policy).toBe('deny-persistent')
    expect(inherited.policies[0]?.key.identity.source).toBe(inherited.plugin.source)
    otherPlugin.close()
    policies = []
    await appendFile(path.join(root, 'index.ts'), '\n// synthetic edit\n')
    await Promise.race([changed, new Promise((_, reject) => setTimeout(() => reject(Error('watch timeout')), 3000))])
    expect(owner.isCurrent(candidate)).toBe(true)
    const replacement = await owner.prepare()
    owner.publish(replacement)
    expect(owner.isCurrent(candidate)).toBe(false)
    expect(() => projection.resolve(context, alias, principal.pluginId)).toThrow('renderer-identity-unavailable')
    expect(() => plugin.binding(context)).toThrow('renderer-development-plugin-unavailable')
    expect(documentPrincipal.isCurrent()).toBe(false)
    plugin.close()
    expect(await allow?.()).toBe(false)
    owner.close()
    expect(await allow?.()).toBe(false)
  } finally {
    owner.close()
    await server.close()
  }
})
