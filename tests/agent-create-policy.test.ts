import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { agentCreatePolicyRecord } from '../packages/cli/src/agent-create-policy.js'
import { agentRuntimePolicyRecord } from '../packages/cli/src/agent-runtime-policy.js'
import { ownerAgentCreateOnce } from '../packages/cli/src/cli/owner-agent-create-once.js'
import { ownerDeclaredAgentRuntimePolicy } from '../packages/cli/src/cli/owner-agent-runtime-policy.js'
import { loadHomeConfig } from '../packages/cli/src/config/home-config.js'
import {
  loadServicePermissionPolicies,
  PermissionPolicyConflictError,
  persistPermissionPoliciesIfUnchanged,
} from '../packages/cli/src/launcher/permission-rpc.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V6 } from '../packages/cli/src/permission-contracts.js'
import {
  MemoryPermissionPolicyStore,
  normalizePluginManifest,
  PermissionBroker,
} from '../packages/cli/src/renderer/platform.js'

const identity = { source: 'file:///fixture', id: 'plugin' }
const manifest = {
  $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V6,
  schemaVersion: 6 as const,
  id: identity.id,
  services: [],
  capabilities: [{ name: 'agents.create' as const, required: true, scope: {} }],
}
const declaration = normalizePluginManifest(manifest, identity.id).capabilities[0]!
const policy = (value: 'ask' | 'allow-persistent' | 'deny-persistent') =>
  agentCreatePolicyRecord({
    profileId: 'default',
    identity: { source: identity.source, pluginId: identity.id },
    declaration,
    policy: value,
  })

it('shows one future-creation policy, synchronizes it, and rechecks the owner before every use', async () => {
  const prompt = vi.fn(async () => 'deny' as const)
  const native = new PermissionBroker(new MemoryPermissionPolicyStore(), { request: prompt })
  const web = new PermissionBroker(new MemoryPermissionPolicyStore(), { request: prompt })
  const artifact = { version: '1.0.0', integrity: `sha256:${'c'.repeat(64)}` as const }
  for (const broker of [native, web]) {
    broker.register(identity, manifest, { pluginId: identity.id, moduleGeneration: 'module-1' }, undefined, artifact)
    expect(broker.snapshots()).toContainEqual(expect.objectContaining({
      capability: 'agents.create',
      scope: { newSessions: true },
      policy: 'ask',
    }))
  }
  const allow = policy('allow-persistent')
  expect(ownerDeclaredAgentRuntimePolicy({ manifest, pluginId: identity.id, record: allow })).toBe(true)
  expect(ownerDeclaredAgentRuntimePolicy({
    manifest: { ...manifest, capabilities: [{ ...manifest.capabilities[0], scope: { sessionIds: ['other'] } }] },
    pluginId: identity.id,
    record: allow,
  })).toBe(false)
  for (const broker of [native, web]) {
    expect(
      await broker.adoptOwnerScopedAgentRuntimePolicy({
        requestId: 'future-allow',
        origin: false,
        identity,
        moduleGeneration: 'module-1',
        expected: [],
        updates: [allow],
        candidate: [allow],
      }),
    ).toBe(true)
  }
  const check = vi.fn(async () => true)
  native.bindOwnerAgentRuntimeOnce(check)
  const connection = { connectionId: 'fixture', generation: 1 }
  native.replaceAgentRuntimeConnection(connection)
  const request = (sessionId: string) => ({
    identity,
    capability: 'agents.create' as const,
    sessionId,
    connection,
    scopeSource: { kind: 'host-create' as const, reservedSessionId: sessionId },
  })
  const first = await native.authorizeAgentRuntime(request('new-one'))
  expect(first.authorized).toBe(true)
  expect(check).toHaveBeenCalledWith(expect.objectContaining({
    persistentCreateFingerprint: allow.key.securityFingerprint,
    createScope: { kind: 'host-create', reservedSessionId: 'new-one' },
  }))
  expect(prompt).not.toHaveBeenCalled()
  const deny = policy('deny-persistent')
  for (const broker of [native, web]) {
    expect(
      await broker.adoptOwnerScopedAgentRuntimePolicy({
        requestId: 'future-deny',
        origin: false,
        identity,
        moduleGeneration: 'module-1',
        expected: [allow],
        updates: [deny],
        candidate: [deny],
      }),
    ).toBe(true)
  }
  expect(native.isAgentRuntimeLeaseActive(identity, first.lease!.leaseId)).toBe(false)
  expect((await native.authorizeAgentRuntime(request('new-two'))).authorized).toBe(false)
  expect(check).toHaveBeenCalledOnce()
  native.dispose()
  web.dispose()
})

it('persists future-creation decisions separately and rejects stale writes and a denied creation', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-agent-create-policy-'))
  const configPath = path.join(root, 'config.json')
  try {
    const allow = policy('allow-persistent')
    await persistPermissionPoliciesIfUnchanged({
      configPath,
      profileId: 'default',
      expected: [],
      assertCurrent: () => {},
    }, [allow])
    expect((await loadHomeConfig(configPath)).permissions).toEqual([])
    expect(await loadServicePermissionPolicies(configPath, 'default')).toEqual([allow])
    const restarted = new PermissionBroker(
      new MemoryPermissionPolicyStore([], [], [], [], [allow]),
      { request: async () => 'deny' },
    )
    restarted.register(identity, manifest, { pluginId: identity.id, moduleGeneration: 'module-2' })
    expect(restarted.snapshots()).toContainEqual(expect.objectContaining({
      capability: 'agents.create',
      scope: { newSessions: true },
      policy: 'allow',
    }))
    restarted.dispose()
    expect(JSON.parse(await readFile(configPath, 'utf8')).permissions).toEqual([])
    await expect(persistPermissionPoliciesIfUnchanged({
      configPath,
      profileId: 'default',
      expected: [],
      assertCurrent: () => {},
    }, [policy('deny-persistent')])).rejects.toBeInstanceOf(PermissionPolicyConflictError)
    const exact = agentRuntimePolicyRecord({
      profileId: 'default',
      identity: { pluginId: identity.id, source: identity.source },
      capability: 'agents.create',
      sessionId: 'new-one',
      policy: 'ask',
    })
    const input = {
      homeDir: root,
      profileId: 'default',
      identity,
      manifest,
      record: exact,
      createScope: { kind: 'host-create', reservedSessionId: 'new-one' },
      current: () => true,
    }
    expect(
      await ownerAgentCreateOnce({
        ...input,
        policies: [allow],
        persistentCreateFingerprint: allow.key.securityFingerprint,
      }),
    ).toBe(true)
    expect(await ownerAgentCreateOnce({ ...input, policies: [policy('deny-persistent')] })).toBe(false)
    expect(
      await ownerAgentCreateOnce({
        ...input,
        policies: [],
        persistentCreateFingerprint: allow.key.securityFingerprint,
      }),
    ).toBe(false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
