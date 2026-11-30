import { webcrypto } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { buildHostDomPermissionAuthorizationPlanV4 } from '../packages/cli/src/capability-risk-catalog.js'
import { ManagerPermissionProofAuthority } from '../packages/cli/src/cli/manager-permission-proof-authority.js'
import { PermissionDecisionJournal } from '../packages/cli/src/cli/permission-decision-journal.js'
import { createServiceRendererPermissionOnce } from '../packages/cli/src/cli/service-renderer-permission-once.js'
import { createStandalonePermissionSigner } from '../packages/cli/src/independent-manager/standalone-permission-signer.js'
import { PermissionAuthorizationViewModel } from '../packages/cli/src/permission-authorization-view-model.js'
import { BrowserPermissionOnceBinding } from '../packages/cli/src/renderer/permission-once-binding.js'
import { standalonePermissionPrompt } from '../packages/cli/src/renderer/standalone-runtime-prompt.js'
import { STANDALONE_PERMISSION_BINDING_MARKER } from '../packages/cli/src/standalone-permission-contract.js'

it('requires and attributes the owner confirmation before a Web Host DOM one-time grant', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'cx-web-host-dom-owner-'))
  const scope = { rendererId: 'a'.repeat(64), profileId: 'default', generation: 'owner-1' }
  const identity = { id: 'demo', source: `https://renderer.cordisx.invalid/plugin/${'b'.repeat(64)}` }
  const ownerIdentity = { id: 'demo', source: 'https://example.test/plugin' }
  const artifact = { version: '1.0.0', integrity: `sha256:${'c'.repeat(64)}` as const }
  const declaration = {
    name: 'ui.host-dom.read' as const,
    required: false,
    scope: { rootIds: ['app.shell'], operations: ['read-text'] },
    rationale: {
      title: { key: 'title', fallback: 'Read page' },
      description: { key: 'description', fallback: 'Read page' },
      feature: { key: 'feature', fallback: 'Feature' },
      deniedBehavior: { key: 'denied', fallback: 'Unavailable' },
    },
    security: { dataUse: 'ephemeral' as const, retention: 'runtime' as const, externalTransfer: false },
  }
  const plan = buildHostDomPermissionAuthorizationPlanV4({
    planId: 'host-dom-1',
    profileId: scope.profileId,
    identity: { pluginId: identity.id, source: identity.source },
    binding: {
      operationId: 'host-dom-1',
      requestId: 'host-dom-1',
      runtimeGeneration: scope.generation,
      moduleGeneration: 'graph-1',
    },
    declaration,
    policies: [],
  })
  const signer = await createStandalonePermissionSigner(scope, { crypto: webcrypto as unknown as Crypto })
  const controller = new AbortController()
  const context = {
    profileId: scope.profileId,
    rendererId: scope.rendererId,
    ownerGeneration: scope.generation,
    signal: controller.signal,
    admitted: true,
  }
  const evidence = { identity, ownerIdentity, moduleGeneration: 'graph-1', artifact, digest: artifact.integrity }
  const bootstrap = {
    permissionAccess: {
      evidence: () => evidence,
      isCurrentEvidence: () => true,
      snapshot: () => [],
      project: () => [],
      resolve: (records: any[]) =>
        records.map(record => ({
          ...record,
          key: { ...record.key, identity: { pluginId: identity.id, source: ownerIdentity.source } },
        })),
    },
  }
  const proof = new ManagerPermissionProofAuthority({
    profileId: scope.profileId,
    generation: scope.generation,
    isCurrent: () => true,
  })
  const journal = new PermissionDecisionJournal({ homeDir, profileId: scope.profileId })
  const channel = createServiceRendererPermissionOnce({
    homeDir,
    profileId: scope.profileId,
    bootstrap: bootstrap as never,
    proof,
    journal,
  })
  let lastRecord: any
  globalThis.__cordisxPermissionOnceRequestV1 = payload => {
    const parsed = JSON.parse(payload) as { record: unknown }
    lastRecord = {
      ...(parsed.record as object),
      key: { ...(parsed.record as any).key, identity: { pluginId: identity.id, source: ownerIdentity.source } },
    }
    void channel.prepare(payload, context).dispatch().then(result =>
      globalThis.__cordisxPermissionOnceReceiveV1?.(JSON.stringify(result))
    )
  }
  const binding = BrowserPermissionOnceBinding.connect(STANDALONE_PERMISSION_BINDING_MARKER)!
  const ordinary = {
    request: async () => undefined,
    requestV4: async () => {
      const view = new PermissionAuthorizationViewModel(plan)
      view.select('ui.host-dom.read', 'allow-once')
      const selected = view.confirm()
      return selected.status === 'confirmed' && selected.decision.schemaVersion === 4 ? selected.decision : undefined
    },
  }
  const prompt = standalonePermissionPrompt(
    ordinary,
    { dispose() {}, isReviewing: () => false, isDomLeaseVisible: () => true } as never,
  )
  try {
    proof.register({ ...context, admitted: false }, signer.publicKey)
    expect(
      prompt.bindHostDomDecision(async (current, decision, currentArtifact) =>
        await binding.authorizeHostDom(signer, currentArtifact, current, decision)
      ),
    ).toBe(true)
    expect(await prompt.requestV4!(plan, identity, { ownerReviewEligible: true, ownerReviewArtifact: artifact }))
      .toMatchObject({ decisions: [{ capability: 'ui.host-dom.read', decision: 'allow-once' }] })
    expect(await journal.recent([lastRecord])).toMatchObject([{
      entry: { client: 'web', changes: [{ capability: 'ui.host-dom.read', policy: 'allow-once' }] },
      committedAt: expect.any(String),
    }])
  } finally {
    binding.dispose()
    prompt.dispose?.()
    signer.close()
    proof.close()
    controller.abort()
    delete globalThis.__cordisxPermissionOnceRequestV1
    await rm(homeDir, { recursive: true, force: true })
  }
})
