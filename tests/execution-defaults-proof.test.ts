import { webcrypto } from 'node:crypto'
import { expect, it } from 'vitest'
import { ManagerPermissionProofAuthority } from '../packages/cli/src/cli/manager-permission-proof-authority.js'
import { createStandalonePermissionSigner } from '../packages/cli/src/independent-manager/standalone-permission-signer.js'

it.each(['standalone', 'native'] as const)(
  'binds a %s execution change to its document, settings, revision, and one use',
  async target => {
    const scope = { rendererId: 'a'.repeat(64), profileId: 'default', generation: 'owner-1' }
    let now = 1_700_000_000_000
    const signer = await createStandalonePermissionSigner(scope, {
      crypto: webcrypto as unknown as Crypto,
      now: () => now,
      target,
    })
    const controller = new AbortController()
    const context = { ...scope, ownerGeneration: scope.generation, signal: controller.signal }
    const authority = new ManagerPermissionProofAuthority({
      profileId: scope.profileId,
      generation: scope.generation,
      isCurrent: () => true,
      now: () => now,
      target,
    })
    try {
      authority.register(context, signer.publicKey)
      const settings = { execution: 'workspace-write', approval: 'on-request' }
      const proof = await signer.signExecutionDefaults('request-1', settings, 3)
      const input = {
        context: { ...context, admitted: true },
        requestId: 'request-1',
        settings,
        expectedRevision: 3,
        proof,
      }
      expect(authority.authorizeExecutionDefaults({ ...input, context })).toBe(false)
      expect(authority.authorizeExecutionDefaults({ ...input, requestId: 'request-2' })).toBe(false)
      expect(authority.authorizeExecutionDefaults({ ...input, settings: { ...settings, execution: 'full-access' } }))
        .toBe(false)
      expect(authority.authorizeExecutionDefaults({ ...input, expectedRevision: 4 })).toBe(false)
      expect(authority.authorizeExecutionDefaults(input)).toBe(true)
      expect(authority.authorizeExecutionDefaults(input)).toBe(false)
      const stale = await signer.signExecutionDefaults('request-3', settings, 3)
      now += 60_001
      expect(authority.authorizeExecutionDefaults({ ...input, requestId: 'request-3', proof: stale })).toBe(false)
      controller.abort()
      expect(authority.authorizeExecutionDefaults({ ...input, requestId: 'request-3', proof: stale })).toBe(false)
    } finally {
      signer.close()
      authority.close()
    }
  },
)
