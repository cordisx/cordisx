import { expect, it, vi } from 'vitest'
import {
  draftAction,
  draftScope,
  harness,
  pendingDraft,
  requestId,
} from './fixtures/native-submission-controller-harness.js'

it('checks the exact selected model again before authorizing an image', async () => {
  let supports = true
  const check = vi.fn(async (selection: { providerId: string; model: string }) =>
    selection.providerId === pendingDraft.providerId && selection.model === pendingDraft.model && supports
  )
  const fixture = harness({ pending: pendingDraft, validateImageSelection: check })
  const prepared = await fixture.controller.prepareSubmission(draftScope, draftAction)
  if (prepared.kind !== 'allow-original') throw new Error('operation not prepared')
  const request = { method: 'thread/start' as const, requestId, operationToken: prepared.operationToken }
  expect((await fixture.controller.consumeMarkedRequest(request)).kind).toBe('dispatch')
  supports = false
  expect(await fixture.controller.authorizeMarkedRequest({ ...request, hasImage: true })).toBe('image-unavailable')
  expect(check).toHaveBeenCalledWith(
    expect.objectContaining({ providerId: pendingDraft.providerId, model: pendingDraft.model }),
  )
  await fixture.controller.dispose()
})
