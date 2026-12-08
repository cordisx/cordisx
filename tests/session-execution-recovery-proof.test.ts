import { webcrypto } from 'node:crypto'
import { JSDOM } from 'jsdom'
import { expect, it, vi } from 'vitest'
import { ManagerPermissionProofAuthority } from '../packages/cli/src/cli/manager-permission-proof-authority.js'
import { createManagerRendererRuntimeApprovals } from '../packages/cli/src/cli/manager-renderer-runtime-approvals.js'
import { createStandalonePermissionSigner } from '../packages/cli/src/independent-manager/standalone-permission-signer.js'
import { consumeRuntimeApprovalClick } from '../packages/cli/src/renderer/runtime-approval-review.js'
import {
  bindSessionExecutionRecovery,
  registerSessionExecutionReviewOutlet,
} from '../packages/cli/src/renderer/session-execution-review-outlet.js'

it('accepts only a signed exact recovery action once', async () => {
  const owner = { rendererId: 'd'.repeat(64), profileId: 'default', generation: 'owner-1' }
  const signer = await createStandalonePermissionSigner(owner, { crypto: webcrypto as unknown as Crypto })
  const controller = new AbortController()
  const context = {
    rendererId: owner.rendererId,
    profileId: owner.profileId,
    ownerGeneration: owner.generation,
    signal: controller.signal,
    admitted: true,
  }
  const proofAuthority = new ManagerPermissionProofAuthority({
    profileId: owner.profileId,
    generation: owner.generation,
    isCurrent: () => !controller.signal.aborted,
  })
  proofAuthority.register({ ...context, admitted: false }, signer.publicKey)
  const reviewer = vi.fn(async () => ({ status: 'unavailable' as const }))
  const server = createManagerRendererRuntimeApprovals({
    profileId: owner.profileId,
    generation: owner.generation,
    proof: proofAuthority,
    registry: () => undefined,
    isCurrent: () => true,
    reviewedExecution: reviewer,
  })
  const action = {
    kind: 'recover-session-execution-v1' as const,
    session: { providerId: 'provider', remoteSessionId: 'one' },
  }
  const requestId = 'recover-once'
  try {
    const proof = await signer.signRuntimeApproval(requestId, action)
    const invoke = (operation: unknown) =>
      server.prepare(
        JSON.stringify({
          version: 1,
          token: 'renderer-binding-placeholder',
          requestId,
          action: 'runtime-approvals',
          operation,
          proof,
        }),
        context,
      ).dispatch()
    expect(await invoke({ ...action, session: { ...action.session, remoteSessionId: 'other' } })).toMatchObject({
      value: { status: 'rejected' },
    })
    expect(reviewer).not.toHaveBeenCalled()
    expect(await invoke(action)).toMatchObject({
      ok: true,
      value: { sessionExecutionReview: { status: 'unavailable' } },
    })
    expect(reviewer).toHaveBeenCalledOnce()
    expect(await invoke(action)).toMatchObject({ value: { status: 'rejected' } })
    expect(reviewer).toHaveBeenCalledOnce()
  } finally {
    controller.abort()
    signer.close()
  }
})

it('does not turn a scripted click into a Host recovery decision', async () => {
  const dom = new JSDOM('<!doctype html><button>Recover</button>')
  const doc = dom.window.document
  const button = doc.querySelector('button')!
  const session = { providerId: 'provider', remoteSessionId: 'one' }
  const dispatched = vi.fn()
  const unregister = registerSessionExecutionReviewOutlet(doc, () => {}, async (action, handle, event) => {
    if (consumeRuntimeApprovalClick(handle, event, action)) dispatched()
    return { status: 'unavailable' }
  })
  const binding = bindSessionExecutionRecovery(button, session)!
  let pending: Promise<unknown> | undefined
  button.addEventListener('click', event => {
    pending = binding.run(event)
  })
  button.click()
  await pending
  expect(dispatched).not.toHaveBeenCalled()
  binding.close()
  unregister()
  dom.window.close()
})
