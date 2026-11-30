import { webcrypto } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { ManagerPermissionProofAuthority } from '../packages/cli/src/cli/manager-permission-proof-authority.js'
import { OwnerAdapterPermissionProof } from '../packages/cli/src/cli/owner-adapter-permission-proof.js'
import { createManagerRendererChannelTaskDefaults } from '../packages/cli/src/cli/manager-renderer-channel-task-defaults.js'
import { createOwnerAdapterChannelTaskDefaults } from '../packages/cli/src/cli/owner-adapter-channel-task-defaults.js'
import { createOwnerAdapterExecutionBridge } from '../packages/cli/src/cli/owner-adapter-execution-bridge.js'
import { createStandalonePermissionSigner } from '../packages/cli/src/independent-manager/standalone-permission-signer.js'
import type { ChannelTaskConfig } from '../packages/cli/src/launcher/channel-task-config.js'

it('shares Channel defaults across Web and native clients and rejects forged, stale or replayed decisions', async () => {
  let config: ChannelTaskConfig = { defaults: {}, scopes: [], permissions: [] }, revision = 0
  const call = vi.fn(async (operation: string, value: unknown, current?: () => boolean) => {
    if (operation === 'model-list') {
      return {
        status: 'ok',
        providers: [],
        runtimes: [{ id: 'codex', status: 'ok', providers: [] }],
        projects: [],
      }
    }
    if (operation === 'task-config') return { status: 'ok', revision, config, globalRuntime: 'codex' }
    const request = value as { config: ChannelTaskConfig; expectedRevision: number }
    if (current && !current()) throw new Error('CHANNEL_TASK_AUTHORIZATION_CHANGED')
    if (request.expectedRevision !== revision) throw new Error('REVISION_CONFLICT')
    config = request.config
    return { status: 'ok', revision: ++revision, config }
  })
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
  const web = createManagerRendererChannelTaskDefaults({
    profileId: 'default',
    generation: 'owner-1',
    isCurrent: () => true,
    proof: authority,
    call: () => call,
  })
  const admitted = { ...webContext, admitted: true }
  const webRequest = (requestId: string, operation: unknown, proof: unknown) =>
    JSON.stringify({
      version: 1,
      token: 'renderer-binding-placeholder',
      requestId,
      action: 'channel-task-defaults',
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
  const handler = createOwnerAdapterChannelTaskDefaults({ proof: nativeProof, call: () => call })
  const invalidate = vi.fn()
  const native = createOwnerAdapterExecutionBridge('fixture-token', {
    permission: value => handler(value, nativeContext),
    invalidate,
  })
  try {
    const read = { kind: 'config' as const }
    const readProof = await webSigner.signChannelTaskDefaults('read-1', read)
    expect(await web.prepare(webRequest('read-1', read, readProof), admitted).dispatch()).toMatchObject({
      value: { status: 'applied', task: { revision: 0, config } },
    })
    await expect(web.prepare(webRequest('read-1', read, readProof), admitted).dispatch()).rejects.toThrow()
    const next: ChannelTaskConfig = {
      ...config,
      defaults: { runtime: 'agy' },
      externalRuntimePermissions: 'runtime-managed',
    }
    const change = { kind: 'save', expectedRevision: 0, config: next } as const
    const proof = await nativeSigner.signChannelTaskDefaults('save-1', change)
    const send = (operation: unknown, signed: unknown) =>
      native.handle({
        version: 1,
        token: 'fixture-token',
        requestId: 'save-1',
        action: 'channel-task-defaults',
        operation,
        proof: signed,
      })
    expect(await send({ ...change, config: { ...next, defaults: { runtime: 'dsh' } } }, { keyId, proof }))
      .toMatchObject({ status: 'unavailable' })
    expect(await send(change, { keyId, proof })).toMatchObject({
      status: 'applied',
      task: { revision: 1, config: next },
    })
    expect(await send(change, { keyId, proof })).toMatchObject({ status: 'unavailable' })
    const updatedProof = await webSigner.signChannelTaskDefaults('read-2', read)
    expect(await web.prepare(webRequest('read-2', read, updatedProof), admitted).dispatch()).toMatchObject({
      value: { status: 'applied', task: { revision: 1, config: next } },
    })
    const stale = { kind: 'save', expectedRevision: 0, config: next } as const
    const staleProof = await webSigner.signChannelTaskDefaults('stale', stale)
    expect(await web.prepare(webRequest('stale', stale, staleProof), admitted).dispatch()).toMatchObject({
      value: { status: 'unavailable', code: 'REVISION_CONFLICT' },
    })
    expect(invalidate).not.toHaveBeenCalled()
  } finally {
    authority.close()
    nativeProof.close()
    webSigner.close()
    nativeSigner.close()
  }
})
