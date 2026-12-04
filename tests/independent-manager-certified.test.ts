import { expect, it, vi } from 'vitest'
import { createCertifiedWebSigner } from '../packages/cli/src/cli/certified-web-signer.js'
import { fixture, rendererId } from './fixtures/standalone-manager-client.js'

it.each([false, true])('accepts only the owner-signed Web certification snapshot (tampered=%s)', async tampered => {
  const signer = createCertifiedWebSigner()
  const replace = vi.fn(), clear = vi.fn()
  let sequence = 0
  const test = fixture({
    certified: {
      publicKey: signer.publicKey,
      replace,
      clear,
      response: () => {
        const now = Date.now()
        const envelope = signer.sign({
          contract: 'cordisx.certified-web-snapshot/v1',
          rendererId,
          profileId: 'work',
          ownerGeneration: 'owner-1',
          sequence: ++sequence,
          issuedAt: now,
          expiresAt: now + 15_000,
          artifacts: [],
        })
        return tampered ? { ...envelope, snapshot: { ...envelope.snapshot, profileId: 'other' } } : envelope
      },
    },
  })
  try {
    expect(await test.manager.ready).toBe(true)
    if (tampered) await vi.waitFor(() => expect(clear).toHaveBeenCalled())
    else await vi.waitFor(() => expect(replace).toHaveBeenCalledOnce())
    if (tampered) expect(replace).not.toHaveBeenCalled()
  } finally {
    await test.manager.close()
    test.dom.window.close()
  }
})
