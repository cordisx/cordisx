import { webcrypto } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ManagerPermissionProofAuthority } from '../packages/cli/src/cli/manager-permission-proof-authority.js'
import { createManagerRendererExecutionDefaults } from '../packages/cli/src/cli/manager-renderer-execution-defaults.js'
import { OwnerAdapterPermissionProof } from '../packages/cli/src/cli/owner-adapter-permission-proof.js'
import { createOwnerAdapterExecutionDefaults } from '../packages/cli/src/cli/owner-adapter-execution-defaults.js'
import { createOwnerAdapterExecutionBridge } from '../packages/cli/src/cli/owner-adapter-execution-bridge.js'
import { projectExecutionDefaultsResult } from '../packages/cli/src/cli/execution-defaults-owner-result.js'
import { createStandalonePermissionSigner } from '../packages/cli/src/independent-manager/standalone-permission-signer.js'
import { ChatExecutionPreferences } from '../packages/cli/src/launcher/chat-execution-preferences.js'
import { createCodexChatSettings } from '../packages/cli/src/launcher/codex-chat-settings.js'

it('shares reviewed defaults across two admitted documents and rejects unreviewed or stale changes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-execution-defaults-'))
  const configPath = path.join(root, 'config.json')
  await writeFile(configPath, JSON.stringify(createDefaultHomeConfig()))
  const preferences = await ChatExecutionPreferences.open({
    file: path.join(root, 'chats.json'),
    configPath,
    appId: 'codex',
    profileId: 'default',
  })
  const native = { executionPreferences: () => preferences, exists: async () => false }
  const callSettings = createCodexChatSettings({ native })
  const call = vi.fn(async (operation: string, args: unknown) =>
    await callSettings(operation.slice('execution:'.length), args)
  )
  const authority = new ManagerPermissionProofAuthority({
    profileId: 'default',
    generation: 'owner-1',
    isCurrent: () => true,
  })
  const clients = await Promise.all(['a', 'b'].map(async char => {
    const scope = { rendererId: char.repeat(64), profileId: 'default', generation: 'owner-1' }
    const signer = await createStandalonePermissionSigner(scope, { crypto: webcrypto as unknown as Crypto })
    const context = {
      rendererId: scope.rendererId,
      profileId: scope.profileId,
      ownerGeneration: scope.generation,
      signal: new AbortController().signal,
    }
    authority.register(context, signer.publicKey)
    return { signer, context: { ...context, admitted: true } }
  }))
  const channel = createManagerRendererExecutionDefaults({
    profileId: 'default',
    generation: 'owner-1',
    isCurrent: () => true,
    proof: authority,
    call,
  })
  const nativeScope = { rendererId: 'c'.repeat(64), profileId: 'default', generation: 'owner-1' }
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
  const nativeHandler = createOwnerAdapterExecutionDefaults({ proof: nativeProof, call })
  const invalidate = vi.fn()
  const nativeBridge = createOwnerAdapterExecutionBridge('fixture-token', {
    permission: async value => await nativeHandler(value, nativeContext),
    invalidate,
  })
  const request = (requestId: string, action: string, rest: Record<string, unknown> = {}) =>
    JSON.stringify({ version: 1, token: 'renderer-binding-placeholder', requestId, action, ...rest })
  try {
    const settings = { execution: 'workspace-write', approval: 'on-request' }
    const unsigned = request('unsigned', 'execution-defaults-set', { settings, expectedRevision: 0, proof: {} })
    expect(await channel.prepare(unsigned, clients[0]!.context).dispatch()).toMatchObject({
      value: { status: 'rejected', reason: 'unavailable' },
    })
    expect(call).not.toHaveBeenCalled()
    const proof = await clients[0]!.signer.signExecutionDefaults('save-1', settings, 0)
    const save = request('save-1', 'execution-defaults-set', { settings, expectedRevision: 0, proof })
    expect(await channel.prepare(save, clients[0]!.context).dispatch()).toMatchObject({
      value: { status: 'applied', execution: { revision: 1, settings } },
    })
    expect(await channel.prepare(save, clients[0]!.context).dispatch()).toMatchObject({
      value: { status: 'rejected', reason: 'unavailable' },
    })
    expect(await channel.prepare(request('read-2', 'execution-defaults'), clients[1]!.context).dispatch())
      .toMatchObject({
        value: { status: 'applied', execution: { revision: 1, settings } },
      })
    const staleProof = await clients[1]!.signer.signExecutionDefaults('save-2', { execution: 'read-only' }, 0)
    expect(
      await channel.prepare(
        request('save-2', 'execution-defaults-set', {
          settings: { execution: 'read-only' },
          expectedRevision: 0,
          proof: staleProof,
        }),
        clients[1]!.context,
      ).dispatch(),
    ).toMatchObject({ value: { status: 'unavailable', code: 'REVISION_CONFLICT' } })
    expect(await preferences.defaults()).toEqual({ revision: 1, settings })
    expect(
      await nativeBridge.handle({
        version: 1,
        token: 'fixture-token',
        requestId: 'native-read',
        action: 'execution-defaults',
      }),
    )
      .toMatchObject({ status: 'applied', execution: { revision: 1, settings } })
    const nativeSettings = { execution: 'read-only', approval: 'never' }
    const nativeDecision = { keyId, proof: await nativeSigner.signExecutionDefaults('native-save', nativeSettings, 1) }
    expect(
      await nativeBridge.handle({
        version: 1,
        token: 'fixture-token',
        requestId: 'native-save',
        action: 'execution-defaults-set',
        settings: nativeSettings,
        expectedRevision: 1,
        proof: nativeDecision,
      }),
    ).toMatchObject({ status: 'applied', execution: { revision: 2, settings: nativeSettings } })
    expect(await channel.prepare(request('read-3', 'execution-defaults'), clients[0]!.context).dispatch())
      .toMatchObject({ value: { status: 'applied', execution: { revision: 2, settings: nativeSettings } } })
    expect(
      await nativeBridge.handle({
        version: 1,
        token: 'fixture-token',
        requestId: 'native-forged',
        action: 'execution-defaults-set',
        settings: { execution: 'full-access' },
        expectedRevision: 2,
        proof: nativeDecision,
      }),
    ).toMatchObject({ status: 'unavailable', code: 'EXECUTION_SETTINGS_UNAVAILABLE' })
    expect(invalidate).not.toHaveBeenCalled()
  } finally {
    nativeSigner.close()
    nativeProof.close()
    for (const client of clients) client.signer.close()
    authority.close()
    await preferences.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('does not confirm a write when its exact revision or saved settings cannot be verified', () => {
  const expected = { revision: 3, settings: { execution: 'workspace-write' as const } }
  expect(() =>
    projectExecutionDefaultsResult({
      status: 'ok',
      scope: 'creation-defaults',
      revision: 4,
      settings: { execution: 'full-access' },
    }, expected)
  ).toThrow('EXECUTION_SETTINGS_RESULT_UNKNOWN')
  expect(() =>
    projectExecutionDefaultsResult({
      status: 'ok',
      scope: 'creation-defaults',
      revision: 5,
      settings: expected.settings,
    }, expected)
  ).toThrow('EXECUTION_SETTINGS_RESULT_UNKNOWN')
  expect(() => projectExecutionDefaultsResult({ status: 'rejected', code: 'EXECUTION_SETTINGS_UNAVAILABLE' }, expected))
    .toThrow('EXECUTION_SETTINGS_RESULT_UNKNOWN')
  expect(projectExecutionDefaultsResult({ status: 'rejected', code: 'REVISION_CONFLICT' }, expected))
    .toEqual({ status: 'unavailable', code: 'REVISION_CONFLICT' })
})

it('retires the native attachment when a dispatched settings write loses its result', async () => {
  const permission = vi.fn(async () => {
    throw new Error('connection-lost')
  })
  const invalidate = vi.fn()
  const bridge = createOwnerAdapterExecutionBridge('fixture-token', { permission, invalidate })
  await expect(bridge.handle({
    version: 1,
    token: 'fixture-token',
    requestId: 'save-unknown',
    action: 'execution-defaults-set',
    settings: { execution: 'read-only' },
    expectedRevision: 0,
    proof: {},
  })).rejects.toThrow('connection-lost')
  expect(permission).toHaveBeenCalledOnce()
  expect(invalidate).toHaveBeenCalledOnce()
})
