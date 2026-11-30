import { webcrypto } from 'node:crypto'
import { expect, it } from 'vitest'
import { agentRuntimePolicyRecord } from '../packages/cli/src/agent-runtime-policy.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V6 } from '../packages/cli/src/permission-contracts.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V12 } from '../packages/cli/src/runtime-exact-request-permissions.js'
import {
  ownerAgentRuntimePolicyScope,
  ownerDeclaredAgentRuntimePolicy,
  ownerHasAgentSessionPolicy,
} from '../packages/cli/src/cli/owner-agent-runtime-policy.js'
import { ManagerPermissionProofAuthority } from '../packages/cli/src/cli/manager-permission-proof-authority.js'
import { createStandalonePermissionSigner } from '../packages/cli/src/independent-manager/standalone-permission-signer.js'
import { unavailableRendererPolicyManifest } from '../packages/cli/src/cli/service-renderer-identity.js'
import { normalizePluginManifest } from '../packages/cli/src/renderer/platform.js'

it('matches an Agent approval policy only to the exact Session declared by the owner package', () => {
  const manifest = {
    $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V6,
    schemaVersion: 6,
    id: 'plugin',
    services: [],
    capabilities: [{ name: 'approvals.answer', required: false, scope: { sessionIds: ['session-a'] } }],
  }
  const record = agentRuntimePolicyRecord({
    profileId: 'default',
    identity: { source: 'file:///fixture', pluginId: 'plugin' },
    capability: 'approvals.answer',
    sessionId: 'session-a',
    policy: 'allow-persistent',
  })
  const accepted = (value: unknown, candidate = record) =>
    ownerDeclaredAgentRuntimePolicy({ manifest: value, pluginId: 'plugin', record: candidate })
  expect(accepted(manifest)).toBe(true)
  expect(
    accepted({ ...manifest, capabilities: [{ ...manifest.capabilities[0], scope: { sessionIds: ['session-b'] } }] }),
  )
    .toBe(false)
  expect(accepted(manifest, { ...record, key: { ...record.key, securityFingerprint: `sha256:${'0'.repeat(64)}` } }))
    .toBe(false)
  const dynamic = {
    ...manifest,
    capabilities: [{
      ...manifest.capabilities[0],
      scope: { sessionIds: { kind: 'host-route-param', routeId: 'room', param: 'sessionId' } },
    }],
  }
  expect(accepted(dynamic)).toBe(true)
  expect(ownerAgentRuntimePolicyScope({ manifest: dynamic, pluginId: 'plugin', record })).toBe('route')
  const unbound = {
    ...manifest,
    capabilities: [{ name: 'sessions.read', required: true, scope: {} }],
  }
  const unboundRecord = agentRuntimePolicyRecord({
    profileId: 'default',
    identity: { source: 'file:///fixture', pluginId: 'plugin' },
    capability: 'sessions.read',
    sessionId: 'session-a',
    policy: 'ask',
  })
  expect(ownerAgentRuntimePolicyScope({ manifest: unbound, pluginId: 'plugin', record: unboundRecord })).toBe('owned')
})

it('recognizes the route branches of task-aware approval declarations without granting a task', () => {
  const route = { kind: 'host-route-param', routeId: 'room', param: 'sessionId' }
  const manifest = {
    $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V12,
    schemaVersion: 12,
    id: 'plugin',
    services: [],
    capabilities: [
      {
        name: 'approvals.request',
        required: false,
        scope: { sessionIds: route, task: { kind: 'agent-task-command', commandId: 'send' } },
      },
      {
        name: 'approvals.answer',
        required: false,
        scope: {
          authorityRequester: { kind: 'approval-authority-requester-route', requester: route },
          taskRequester: { kind: 'agent-task-command', commandId: 'send' },
        },
      },
    ],
  }
  const record = (capability: 'approvals.request' | 'approvals.answer') =>
    agentRuntimePolicyRecord({
      profileId: 'default',
      identity: { source: 'file:///fixture', pluginId: 'plugin' },
      capability,
      sessionId: 'owned-session',
      policy: 'allow-persistent',
    })
  expect(ownerHasAgentSessionPolicy(manifest, 'plugin')).toBe(true)
  expect(ownerAgentRuntimePolicyScope({ manifest, pluginId: 'plugin', record: record('approvals.request') }))
    .toBe('route')
  expect(ownerAgentRuntimePolicyScope({ manifest, pluginId: 'plugin', record: record('approvals.answer') }))
    .toBe('owned')
  expect(unavailableRendererPolicyManifest(manifest, 'plugin').capabilities).toHaveLength(2)
  const taskOnly = {
    ...manifest,
    capabilities: [{
      ...manifest.capabilities[0],
      scope: {
        task: { kind: 'agent-task-command', commandId: 'send' },
      },
    }],
  }
  expect(ownerHasAgentSessionPolicy(taskOnly, 'plugin')).toBe(true)
  expect(ownerAgentRuntimePolicyScope({ manifest: taskOnly, pluginId: 'plugin', record: record('approvals.request') }))
    .toBeUndefined()
  const normalized = normalizePluginManifest(taskOnly, 'plugin')
  const declaration = normalized.capabilities[0]!
  const taskRecord = agentRuntimePolicyRecord({
    profileId: 'default',
    identity: { source: 'file:///fixture', pluginId: 'plugin' },
    capability: 'approvals.request',
    sessionId: 'owned-session',
    policy: 'allow-persistent',
    taskPolicy: { kind: 'agent-task-command', commandId: 'send' },
    manifestScope: { declaration },
  })
  expect(ownerAgentRuntimePolicyScope({ manifest: taskOnly, pluginId: 'plugin', record: taskRecord })).toBe('owned')
  expect(unavailableRendererPolicyManifest(taskOnly, 'plugin').capabilities).toHaveLength(1)
  expect(ownerDeclaredAgentRuntimePolicy({
    manifest: {
      ...taskOnly,
      capabilities: [{
        ...taskOnly.capabilities[0],
        scope: { task: { kind: 'agent-task-command', commandId: 'other' } },
      }],
    },
    pluginId: 'plugin',
    record: taskRecord,
  })).toBe(false)
})

it('projects Session declarations without executable plugin code for a Web policy-only plugin', () => {
  const manifest = {
    $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V6,
    schemaVersion: 6,
    id: 'plugin',
    services: [],
    capabilities: [
      { name: 'sessions.read', required: false, scope: { sessionIds: ['session-a'] } },
      {
        name: 'approvals.answer',
        required: false,
        scope: { sessionIds: { kind: 'host-route-param', routeId: 'room', param: 'sessionId' } },
      },
      { name: 'sessions.get', required: true, scope: {} },
    ],
  }
  const projected = unavailableRendererPolicyManifest(manifest, 'plugin')
  expect(projected.services).toEqual([])
  expect(projected.capabilities).toMatchObject([
    { name: 'sessions.read', scope: { sessionIds: ['session-a'] } },
    { name: 'approvals.answer', scope: { sessionIds: { kind: 'host-route-param', routeId: 'room' } } },
    { name: 'sessions.get', scope: {} },
  ])
})

it.each(['standalone', 'native'] as const)(
  'requires a signed, non-replayed %s decision for the exact Session policy',
  async target => {
    const scope = { rendererId: 'a'.repeat(64), profileId: 'default', generation: 'owner-1' }
    const identity = {
      id: 'plugin',
      source: target === 'native' ? 'file:///fixture' : `https://renderer.cordisx.invalid/plugin/${'b'.repeat(64)}`,
    }
    const artifact = { version: '1.0.0', integrity: `sha256:${'c'.repeat(64)}` as const }
    const record = agentRuntimePolicyRecord({
      profileId: scope.profileId,
      identity: { pluginId: identity.id, source: identity.source },
      capability: 'sessions.read',
      sessionId: 'session-a',
      policy: 'allow-persistent',
    })
    const signer = await createStandalonePermissionSigner(scope, { crypto: webcrypto as unknown as Crypto, target })
    const controller = new AbortController()
    const context = {
      rendererId: scope.rendererId,
      profileId: scope.profileId,
      ownerGeneration: scope.generation,
      signal: controller.signal,
    }
    const authority = new ManagerPermissionProofAuthority({
      profileId: scope.profileId,
      generation: scope.generation,
      target,
      isCurrent: () => true,
    })
    try {
      authority.register(context, signer.publicKey)
      await expect(signer.sign('review-1', [record])).rejects.toThrow()
      expect(signer.noteRuntimePolicy(
        {
          identity,
          profileId: scope.profileId,
          runtimeGeneration: scope.generation,
          moduleGeneration: 'module-1',
          artifact,
        },
        record,
        'ask',
      )).toBeTypeOf('function')
      const proof = await signer.sign('review-1', [record])
      const input = {
        context: { ...context, admitted: true },
        requestId: 'review-1',
        records: [record],
        expected: [],
        moduleGeneration: 'module-1',
        artifact,
        proof,
      }
      expect(authority.authorize({ ...input, artifact: { ...artifact, version: '2.0.0' } })).toBe(false)
      expect(authority.authorize(input)).toBe(true)
      expect(authority.authorize(input)).toBe(false)
    } finally {
      controller.abort()
      authority.close()
      signer.close()
    }
  },
)
