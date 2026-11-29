import { webcrypto } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { ManagerPermissionProofAuthority } from '../packages/cli/src/cli/manager-permission-proof-authority.js'
import { OwnerAdapterPermissionProof } from '../packages/cli/src/cli/owner-adapter-permission-proof.js'
import { createManagerRendererRuntimeApprovals } from '../packages/cli/src/cli/manager-renderer-runtime-approvals.js'
import { createOwnerAdapterRuntimeApprovals } from '../packages/cli/src/cli/owner-adapter-runtime-approvals.js'
import { createOwnerAdapterExecutionBridge } from '../packages/cli/src/cli/owner-adapter-execution-bridge.js'
import { createStandalonePermissionSigner } from '../packages/cli/src/independent-manager/standalone-permission-signer.js'
import { ServiceApprovalRegistry } from '../packages/cli/src/launcher/service-approval-registry.js'
import { ChannelAcpApprovals } from '../packages/cli/src/launcher/channel-acp-approvals.js'

it('shares exact approvals across admitted clients, rejects forgery, and records the deciding client', async () => {
  const registry = new ServiceApprovalRegistry(), acp = new ChannelAcpApprovals(), controller = new AbortController()
  acp.subscribe(event => registry.observe(event, async value => acp.answer(value)))
  const runtime = acp.request('task', 'turn', {
    sessionId: 'private-native-id',
    toolCall: { toolCallId: 'tool', title: 'Write project file' },
    options: [{ optionId: 'once', name: 'Once', kind: 'allow_once' }],
  }, controller.signal)
  const webScope = { rendererId: 'a'.repeat(64), profileId: 'default', generation: 'owner-1' }
  const webSigner = await createStandalonePermissionSigner(webScope, { crypto: webcrypto as unknown as Crypto })
  const webContext = {
    rendererId: webScope.rendererId,
    profileId: webScope.profileId,
    ownerGeneration: webScope.generation,
    signal: new AbortController().signal,
  }
  const authority = new ManagerPermissionProofAuthority({
    profileId: 'default',
    generation: 'owner-1',
    isCurrent: () => true,
  })
  authority.register(webContext, webSigner.publicKey)
  const web = createManagerRendererRuntimeApprovals({
    profileId: 'default',
    generation: 'owner-1',
    isCurrent: () => true,
    proof: authority,
    registry: () => registry,
  })
  const admitted = { ...webContext, admitted: true }
  const request = (requestId: string, operation: unknown, proof: unknown) =>
    JSON.stringify({
      version: 1,
      token: 'renderer-binding-placeholder',
      requestId,
      action: 'runtime-approvals',
      operation,
      proof,
    })
  const nativeScope = { rendererId: 'b'.repeat(64), profileId: 'default', generation: 'owner-1' }
  const nativeSigner = await createStandalonePermissionSigner(nativeScope, {
    crypto: webcrypto as unknown as Crypto,
    target: 'native',
  })
  const nativeProof = new OwnerAdapterPermissionProof(nativeScope)
  const nativeContext = {
    rendererId: nativeScope.rendererId,
    signal: new AbortController().signal,
    secret: 'd'.repeat(64),
    current: () => true,
    live: () => true,
  }
  const keyId = 'e'.repeat(64)
  nativeProof.register(nativeContext, keyId, nativeSigner.publicKey)
  const handler = createOwnerAdapterRuntimeApprovals({ proof: nativeProof, registry: () => registry })
  const invalidate = vi.fn()
  const native = createOwnerAdapterExecutionBridge('fixture-token', {
    permission: value => handler(value, nativeContext),
    invalidate,
  })
  try {
    const list = { kind: 'list' as const }
    await expect(web.prepare(request('bad-list', list, {}), admitted).dispatch()).rejects.toThrow()
    const listProof = await webSigner.signRuntimeApproval('read-1', list)
    const read = request('read-1', list, listProof)
    const result = await web.prepare(read, admitted).dispatch() as {
      value: { runtimeApprovals: ReturnType<ServiceApprovalRegistry['listAll']> }
    }
    expect(result.value.runtimeApprovals).toHaveLength(1)
    expect(JSON.stringify(result)).not.toContain('private-native-id')
    await expect(web.prepare(read, admitted).dispatch()).rejects.toThrow()
    const item = result.value.runtimeApprovals[0]!
    const decision = { kind: 'answer', id: item.id, threadId: item.threadId, decision: 'accept' } as const
    const validProof = await nativeSigner.signRuntimeApproval('native-answer', decision)
    const send = (operation: unknown, proof: unknown) =>
      native.handle({
        version: 1,
        token: 'fixture-token',
        requestId: 'native-answer',
        action: 'runtime-approvals',
        operation,
        proof,
      })
    expect(await send({ ...decision, decision: 'decline' }, { keyId, proof: validProof }))
      .toMatchObject({ status: 'unavailable' })
    expect(await send(decision, { keyId, proof: validProof }))
      .toMatchObject({ status: 'applied', runtimeApprovalResult: 'submitted' })
    expect(await runtime).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
    expect(await send(decision, { keyId, proof: validProof })).toMatchObject({ status: 'unavailable' })
    acp.observed('task', 'turn', 'tool')
    const observedProof = await webSigner.signRuntimeApproval('read-2', list)
    expect(await web.prepare(request('read-2', list, observedProof), admitted).dispatch()).toMatchObject({
      value: { runtimeApprovals: [{ id: item.id, state: 'resolved', source: 'codex', decision: 'accept' }] },
    })
    expect(invalidate).not.toHaveBeenCalled()
  } finally {
    controller.abort()
    registry.close()
    acp.dispose()
    authority.close()
    nativeProof.close()
    webSigner.close()
    nativeSigner.close()
  }
})
