import { expect } from 'vitest'
import { PermissionDecisionJournal } from '../../packages/cli/src/cli/permission-decision-journal.js'
import { OwnerAdapterSessions } from '../../packages/cli/src/cli/owner-adapter-sessions.js'
import { createStandalonePermissionSigner } from '../../packages/cli/src/independent-manager/standalone-permission-signer.js'
import { loadServicePermissionPolicies } from '../../packages/cli/src/launcher/permission-rpc.js'
import { verifyOwnerPolicyPacket } from '../../packages/cli/src/renderer/owner-policy-verification.js'
import { PermissionBroker } from '../../packages/cli/src/renderer/platform.js'
import { fixture } from './service-renderer-bootstrap-fixture.js'

type Signer = Awaited<ReturnType<typeof createStandalonePermissionSigner>>

/** Exercise the same policy and origin journal through both attached clients. */
export async function verifyFutureAgentPolicy(input: {
  f: Awaited<ReturnType<typeof fixture>>
  native: OwnerAdapterSessions
  nativeBroker: PermissionBroker
  webBroker: PermissionBroker
  nativeSigner: Signer
  opened: NonNullable<Awaited<ReturnType<OwnerAdapterSessions['open']>>>
  ownerIdentity: Parameters<PermissionBroker['reviewScopedAgentRuntimePolicy']>[0]
  item: { moduleGeneration: string }
  artifact: Parameters<Signer['noteRuntimePolicy']>[0]['artifact']
  unknown: () => void
  journal: PermissionDecisionJournal
  loadPolicies: () => ReturnType<typeof loadServicePermissionPolicies>
}): Promise<void> {
  const {
    f,
    native,
    nativeBroker,
    webBroker,
    nativeSigner,
    opened,
    ownerIdentity,
    item,
    artifact,
    unknown,
    journal,
    loadPolicies,
  } = input
  const target = nativeBroker.snapshots().find(value =>
    value.capability === 'agents.create' && value.scope.newSessions === true
  )!
  expect(target.policy).toBe('allow')
  const reviewed = nativeBroker.reviewScopedAgentRuntimePolicy(
    ownerIdentity,
    'agents.create',
    target.fingerprint,
    'deny-persistent',
  )
  expect(nativeSigner.noteRuntimePolicy(
    {
      identity: ownerIdentity,
      profileId: f.profileId,
      runtimeGeneration: f.generation,
      moduleGeneration: item.moduleGeneration,
      artifact,
    },
    reviewed.record,
    reviewed.observed,
  )).toBeTypeOf('function')
  const savingCreate = nativeBroker.setScopedAgentRuntimePolicy(
    ownerIdentity,
    'agents.create',
    target.fingerprint,
    'deny-persistent',
  )
  const command = (await native.poll(opened.sessionId, opened.grant, 5_000))!.command!
  const transition = (await verifyOwnerPolicyPacket(command.payload, {
    profileId: f.profileId,
    generation: f.generation,
    rendererId: opened.rendererId,
    key: opened.policyPublicKey,
  }))!
  expect(transition.origin).toBe(true)
  expect(await nativeBroker.adoptOwnerScopedAgentRuntimePolicy({ ...transition, onUnknown: unknown })).toBe(true)
  const waitingWeb = f.sessions.poll(f.invocation, 5_000)
  expect(
    await native.acknowledge(opened.sessionId, opened.grant, {
      id: command.id,
      sequence: command.sequence,
      ok: true,
      value: {
        rendererId: opened.rendererId,
        ownerGeneration: f.generation,
        handoffId: transition.handoffId,
        requestId: transition.requestId,
        moduleGeneration: item.moduleGeneration,
        adopted: true,
      },
    }),
  ).toBe(true)
  const webUpdate = (await waitingWeb as any).value.command
  expect(await webBroker.adoptOwnerScopedAgentRuntimePolicy(webUpdate.payload)).toBe(true)
  expect(
    await f.sessions.acknowledge(f.invocation, {
      id: webUpdate.id,
      sequence: webUpdate.sequence,
      ok: true,
      value: {
        rendererId: f.handle.rendererId,
        ownerGeneration: f.generation,
        handoffId: webUpdate.payload.handoffId,
        requestId: webUpdate.payload.requestId,
        moduleGeneration: item.moduleGeneration,
        adopted: true,
      },
    }),
  ).toEqual({ status: 'ok', value: { accepted: true } })
  await savingCreate
  expect(webBroker.snapshots()).toContainEqual(expect.objectContaining({
    capability: 'agents.create',
    scope: { newSessions: true },
    policy: 'deny',
  }))
  expect((await loadPolicies()).find(value => value.schemaVersion === 6)?.policy).toBe('deny-persistent')
  expect(await journal.recent(await loadPolicies())).toEqual(expect.arrayContaining([
    expect.objectContaining({
      entry: expect.objectContaining({
        client: 'web',
        changes: [expect.objectContaining({ capability: 'agents.create', policy: 'allow-persistent' })],
      }),
      committedAt: expect.any(String),
    }),
    expect.objectContaining({
      entry: expect.objectContaining({
        client: 'codex',
        changes: [expect.objectContaining({ capability: 'agents.create', policy: 'deny-persistent' })],
      }),
      committedAt: expect.any(String),
    }),
  ]))
}
