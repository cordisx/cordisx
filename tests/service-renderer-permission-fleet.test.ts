import { expect, it, vi } from 'vitest'
import { ManagerRendererCommandPeer } from '../packages/cli/src/cli/manager-renderer-peer.js'
import { synchronizeServiceRendererPolicies } from '../packages/cli/src/cli/service-renderer-permission-fleet.js'
import type { CordisXPersistedPermissionPolicyRecord } from '../packages/cli/src/permission-persistence.js'
import {
  CORDISX_PERMISSION_POLICY_SCHEMA_V2,
  CORDISX_PERMISSION_POLICY_SCHEMA_V4,
} from '../packages/cli/src/permission-contracts.js'
import {
  CORDISX_CAPABILITY_CATALOG_VERSION,
  CORDISX_CAPABILITY_CATALOG_VERSION_V4,
} from '../packages/cli/src/capability-risk-catalog.js'
import {
  hostDomPermissionAuthorizationKeyV4,
  normalizePermissionPolicyRecordV4,
} from '../packages/cli/src/permission-model-v4.js'
import {
  normalizePermissionPolicyRecordV2,
  permissionSecurityFingerprint,
} from '../packages/cli/src/permission-model-v2.js'
import { exactDomPermissionPolicies } from './helpers/dom-permission.js'

const scope = { homeDigest: 'a'.repeat(64), ownerAppId: 'codex', profileId: 'work', generation: 'owner-1' }
const originalSource = 'file:///fixture-private/channel'
function fixture(pluginId = 'channel', overrides?: readonly CordisXPersistedPermissionPolicyRecord[]) {
  const [policy] = exactDomPermissionPolicies(scope.profileId, [{
    id: pluginId,
    entry: '/fixture.js',
    pointIds: ['manager.content'],
  }])
  const candidate = overrides ?? [{
    ...policy!,
    key: { ...policy!.key, identity: { ...policy!.key.identity, source: originalSource } },
  }]
  const peers = ['1', '2'].map((digit) =>
    new ManagerRendererCommandPeer({
      scope,
      identity: {
        appId: 'manager',
        adapterId: 'independent-manager',
        rendererId: digit.repeat(64),
        pid: 42,
        processStartedAt: 'fixture',
      },
      sessionId: digit.repeat(64),
    })
  )
  let current = true
  const fence = vi.fn(() => {
    current = false
    for (const peer of peers) peer.close()
  })
  const targets = peers.map((peer, index) => {
    const identity = {
      id: pluginId,
      source: `https://renderer.cordisx.invalid/plugin/${String(index + 3).repeat(64)}`,
    }
    return {
      peer,
      origin: false,
      project: (records: readonly CordisXPersistedPermissionPolicyRecord[]) => ({
        identity,
        moduleGeneration: `channel-${index + 1}`,
        policies: records.map(record => ({
          ...record,
          key: { ...record.key, identity: { ...record.key.identity, source: identity.source } },
        })),
      }),
    }
  })
  const run = () =>
    synchronizeServiceRendererPolicies({
      scope,
      peers: targets,
      requestId: 'request-1',
      expected: [],
      updates: candidate,
      candidate,
      isCurrent: () => current,
      fence,
    })
  return { peers, targets, fence, run, invalidate: () => current = false }
}

it('sends every policy in a runtime batch to each scoped Manager', async () => {
  const declarations = [
    { name: 'models.read' as const, required: true, scope: { providers: ['codex'] } },
    { name: 'tasks.catalog.read' as const, required: true, scope: { providers: ['codex'] } },
  ]
  const records = declarations.map(declaration =>
    normalizePermissionPolicyRecordV2({
      $schema: CORDISX_PERMISSION_POLICY_SCHEMA_V2,
      schemaVersion: 2,
      key: {
        profileId: scope.profileId,
        identity: { pluginId: 'fixture-service', source: originalSource },
        capability: declaration.name,
        scope: declaration.scope,
        securityFingerprint: permissionSecurityFingerprint(CORDISX_CAPABILITY_CATALOG_VERSION, declaration),
      },
      policy: 'allow-persistent',
    })
  )
  const f = fixture('fixture-service', records)
  try {
    const pending = f.run()
    const commands = await Promise.all(f.peers.map(async peer => await peer.next()))
    for (const [index, command] of commands.entries()) {
      const payload = command!.payload as { updates: typeof records }
      expect(payload.updates.map(record => record.key.capability)).toEqual(['models.read', 'tasks.catalog.read'])
      expect(JSON.stringify(payload)).not.toContain(originalSource)
      expect(acknowledge(f.peers[index]!, command!)).toBe(true)
    }
    expect(await pending).toBe(true)
  } finally {
    for (const peer of f.peers) peer.close()
  }
})

it('delivers mixed installation policies as ordered, owner-fenced handoffs', async () => {
  const declaration = { name: 'models.read' as const, required: true, scope: { providers: ['codex'] } }
  const identity = { pluginId: 'fixture-service', source: originalSource }
  const model = normalizePermissionPolicyRecordV2({
    $schema: CORDISX_PERMISSION_POLICY_SCHEMA_V2,
    schemaVersion: 2,
    key: {
      profileId: scope.profileId,
      identity,
      capability: declaration.name,
      scope: declaration.scope,
      securityFingerprint: permissionSecurityFingerprint(CORDISX_CAPABILITY_CATALOG_VERSION, declaration),
    },
    policy: 'allow-persistent',
  })
  const hostDom = normalizePermissionPolicyRecordV4({
    $schema: CORDISX_PERMISSION_POLICY_SCHEMA_V4,
    schemaVersion: 4,
    key: hostDomPermissionAuthorizationKeyV4({
      profileId: scope.profileId,
      identity,
      catalogVersion: CORDISX_CAPABILITY_CATALOG_VERSION_V4,
      declaration: {
        name: 'ui.host-dom.read',
        required: true,
        rationale: {
          title: { key: 'title' },
          description: { key: 'description' },
          feature: { key: 'feature' },
          deniedBehavior: { key: 'denied' },
        },
        security: { dataUse: 'ephemeral', retention: 'runtime', externalTransfer: false },
        scope: { rootIds: ['app.shell'], operations: ['read-text'] },
      },
    }),
    policy: 'allow-persistent',
  })
  const f = fixture('fixture-service', [model, hostDom])
  try {
    const pending = f.run()
    for (const version of [2, 4]) {
      const commands = await Promise.all(f.peers.map(async peer => await peer.next()))
      for (const [index, command] of commands.entries()) {
        expect((command!.payload as { updates: { schemaVersion: number }[] }).updates.map(item => item.schemaVersion))
          .toEqual([version])
        expect(JSON.stringify(command)).not.toContain(originalSource)
        expect(acknowledge(f.peers[index]!, command!)).toBe(true)
      }
    }
    expect(await pending).toBe(true)
    expect(f.fence).not.toHaveBeenCalled()
  } finally {
    for (const peer of f.peers) peer.close()
  }
})

function acknowledge(peer: ManagerRendererCommandPeer, command: NonNullable<Awaited<ReturnType<typeof peer.next>>>) {
  const payload = command.payload as { handoffId: string; moduleGeneration: string }
  return peer.acknowledge({
    id: command.id,
    sequence: command.sequence,
    ok: true,
    value: {
      rendererId: peer.identity.rendererId,
      ownerGeneration: scope.generation,
      handoffId: payload.handoffId,
      requestId: 'request-1',
      moduleGeneration: payload.moduleGeneration,
      adopted: true,
    },
  })
}

it('waits for each scoped Manager receipt and never sends the owner source', async () => {
  const f = fixture()
  try {
    let settled = false
    const pending = f.run().then(result => {
      settled = true
      return result
    })
    const commands = await Promise.all(f.peers.map(async peer => await peer.next()))
    expect(commands.map(command => command?.method)).toEqual(['permission-policy', 'permission-policy'])
    expect(JSON.stringify(commands)).not.toContain(originalSource)
    expect((commands[0]!.payload as { identity: unknown }).identity).not.toEqual(
      (commands[1]!.payload as { identity: unknown }).identity,
    )
    expect(acknowledge(f.peers[0]!, commands[0]!)).toBe(true)
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(acknowledge(f.peers[1]!, commands[1]!)).toBe(true)
    expect(await pending).toBe(true)
    expect(f.fence).not.toHaveBeenCalled()
  } finally {
    for (const peer of f.peers) peer.close()
  }
})

it('delivers an installed plugin decision through each renderer alias and waits for both receipts', async () => {
  const f = fixture('fixture-service')
  try {
    const pending = f.run()
    const commands = await Promise.all(f.peers.map(async peer => await peer.next()))
    expect(commands.map(command => (command?.payload as { identity: { id: string } }).identity.id))
      .toEqual(['fixture-service', 'fixture-service'])
    expect(JSON.stringify(commands)).not.toContain(originalSource)
    expect(acknowledge(f.peers[0]!, commands[0]!)).toBe(true)
    expect(acknowledge(f.peers[1]!, commands[1]!)).toBe(true)
    expect(await pending).toBe(true)
  } finally {
    for (const peer of f.peers) peer.close()
  }
})

it('fences the reservation when a peer reports the wrong policy generation', async () => {
  const f = fixture()
  const pending = f.run()
  const commands = await Promise.all(f.peers.map(async peer => await peer.next()))
  expect(acknowledge(f.peers[0]!, commands[0]!)).toBe(true)
  const command = commands[1]!
  expect(f.peers[1]!.acknowledge({
    id: command.id,
    sequence: command.sequence,
    ok: true,
    value: {
      rendererId: f.peers[1]!.identity.rendererId,
      ownerGeneration: scope.generation,
      handoffId: (command.payload as { handoffId: string }).handoffId,
      requestId: 'request-1',
      moduleGeneration: 'wrong-generation',
      adopted: true,
    },
  })).toBe(true)
  expect(await pending).toBe(false)
  expect(f.fence).toHaveBeenCalledOnce()
  expect(f.peers.every(peer => peer.closed)).toBe(true)
})

it('fences an invalidated reservation even after both pages acknowledge', async () => {
  const f = fixture()
  const pending = f.run()
  const commands = await Promise.all(f.peers.map(async peer => await peer.next()))
  expect(acknowledge(f.peers[0]!, commands[0]!)).toBe(true)
  f.invalidate()
  expect(acknowledge(f.peers[1]!, commands[1]!)).toBe(true)
  expect(await pending).toBe(false)
  expect(f.fence).toHaveBeenCalledOnce()
})
