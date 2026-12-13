import { webcrypto } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { createCertifiedWebSigner } from '../packages/cli/src/cli/certified-web-signer.js'
import { createCertifiedWebVerifier } from '../packages/cli/src/renderer/certified-web-verifier.js'
import {
  MemoryPermissionPolicyStore,
  normalizePluginManifest,
  PermissionBroker,
} from '../packages/cli/src/renderer/platform.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V4 } from '../packages/cli/src/permission-contracts.js'
import {
  CORDISX_PLUGIN_MANIFEST_SCHEMA_V13,
  normalizePluginManifestV13,
} from '../packages/cli/src/runtime-exact-request-permissions.js'
import { createServiceRendererCertified } from '../packages/cli/src/cli/service-renderer-certified.js'
import { createStandaloneCertifiedSync } from '../packages/cli/src/independent-manager/standalone-certified-sync.js'
import { exactCertification } from './suites/plugin-lifecycle.fixtures.js'

afterEach(() => vi.useRealTimers())

it('authenticates a renderer-scoped snapshot, rejects tampering and expires its grants', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  vi.setSystemTime(new Date('2026-09-01T00:00:00Z'))
  const signer = createCertifiedWebSigner()
  const scope = { rendererId: 'a'.repeat(64), profileId: 'work', ownerGeneration: 'owner-1' }
  const snapshot = {
    contract: 'cordisx.certified-web-snapshot/v1' as const,
    ...scope,
    sequence: 1,
    issuedAt: Date.now(),
    expiresAt: Date.now() + 10_000,
    artifacts: [{
      alias: `https://renderer.cordisx.invalid/plugin/${'b'.repeat(64)}`,
      reference: {
        kind: 'host-verified-certified-artifact' as const,
        pluginId: 'plugin',
        version: '1.0.0',
        integrity: `sha256:${'c'.repeat(64)}` as const,
        fingerprint: `sha256:${'d'.repeat(64)}` as const,
        revision: '2026-08-30T00:00:00Z',
        expiresAt: '2026-09-30T00:00:00Z',
      },
    }],
  }
  const sink = { replace: vi.fn(), clear: vi.fn() }
  const verifier = await createCertifiedWebVerifier({
    crypto: webcrypto as unknown as Crypto,
    publicKey: signer.publicKey as JsonWebKey,
    scope,
    sink,
  })
  const signed = signer.sign(snapshot)
  expect(await verifier.accept({ ...signed, snapshot: { ...snapshot, profileId: 'other' } })).toBe(false)
  expect(await verifier.accept(signed)).toBe(true)
  expect(sink.replace).toHaveBeenCalledOnce()
  expect(await verifier.accept(signed)).toBe(false)
  const badSignature = signer.sign({ ...snapshot, sequence: 2 })
  expect(await verifier.accept({ ...badSignature, snapshot: { ...badSignature.snapshot, sequence: 3 } })).toBe(false)
  await vi.advanceTimersByTimeAsync(10_000)
  expect(sink.clear).toHaveBeenCalledOnce()
  expect(await verifier.accept(badSignature)).toBe(false)
  verifier.close()
})

it('does not let renderer JSON hooks change the bytes being verified', async () => {
  const signer = createCertifiedWebSigner()
  const scope = { rendererId: 'a'.repeat(64), profileId: 'work', ownerGeneration: 'owner-1' }
  const now = Date.now()
  const signed = signer.sign({
    contract: 'cordisx.certified-web-snapshot/v1',
    ...scope,
    sequence: 1,
    issuedAt: now,
    expiresAt: now + 10_000,
    artifacts: [],
  })
  const sink = { replace: vi.fn(), clear: vi.fn() }
  const verifier = await createCertifiedWebVerifier({
    crypto: webcrypto as unknown as Crypto,
    publicKey: signer.publicKey,
    scope,
    sink,
  })
  const original = JSON.stringify
  const oldHook = Object.getOwnPropertyDescriptor(Object.prototype, 'toJSON')
  let accepted = false
  try {
    JSON.stringify = (() => '{}') as typeof JSON.stringify
    Object.defineProperty(Object.prototype, 'toJSON', { configurable: true, value: () => ({}) })
    accepted = await verifier.accept({ ...signed, snapshot: { ...signed.snapshot, sequence: 2 } })
  } finally {
    JSON.stringify = original
    if (oldHook) Object.defineProperty(Object.prototype, 'toJSON', oldHook)
    else delete (Object.prototype as { toJSON?: unknown }).toJSON
    verifier.close()
  }
  expect(accepted).toBe(false)
  expect(sink.replace).not.toHaveBeenCalled()
})

it('delivers only verified alias references to the broker and revokes both UI and runtime grants', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  vi.setSystemTime(new Date('2026-09-01T00:00:00Z'))
  const signer = createCertifiedWebSigner()
  const scope = { rendererId: 'a'.repeat(64), profileId: 'work', ownerGeneration: 'owner-1' }
  const source = `https://renderer.cordisx.invalid/plugin/${'b'.repeat(64)}`
  const identity = { source, id: 'plugin' }, integrity = `sha256:${'c'.repeat(64)}` as const
  const snapshot = {
    contract: 'cordisx.certified-web-snapshot/v1' as const,
    ...scope,
    sequence: 1,
    issuedAt: Date.now(),
    expiresAt: Date.now() + 10_000,
    artifacts: [{
      alias: source,
      reference: {
        kind: 'host-verified-certified-artifact' as const,
        pluginId: identity.id,
        version: '1.0.0',
        integrity,
        fingerprint: `sha256:${'d'.repeat(64)}` as const,
        revision: '2026-08-30T00:00:00Z',
        expiresAt: '2026-09-30T00:00:00Z',
      },
    }],
  }
  const broker = new PermissionBroker(
    new MemoryPermissionPolicyStore(),
    { request: async () => 'deny' },
    () => new Date(),
    100,
    'work',
    'owner-1',
  )
  const manifest = normalizePluginManifest({
    $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V4,
    schemaVersion: 4,
    id: identity.id,
    services: [],
    capabilities: [{ name: 'models.read', required: false, scope: { providers: ['codex'] } }],
  }, identity.id)
  broker.register(identity, manifest, { pluginId: identity.id, moduleGeneration: 'module-1' }, undefined, {
    version: '1.0.0',
    integrity,
  })
  const verifier = await createCertifiedWebVerifier({
    crypto: webcrypto as unknown as Crypto,
    publicKey: signer.publicKey as JsonWebKey,
    scope,
    sink: {
      replace: value => broker.replaceCertifiedWebSnapshot(value),
      clear: () => broker.clearCertifiedWebSnapshot(),
    },
  })
  expect(broker.domAccess(identity, 'manager.content').authorized).toBe(false)
  expect(await verifier.accept(signer.sign(snapshot))).toBe(true)
  expect(broker.domAccess(identity, 'manager.content')).toMatchObject({
    authorized: true,
    authorizationOrigin: 'certified-policy',
  })
  const runtime = await broker.authorize(identity, 'models.read', { providerId: 'codex' })
  expect(runtime.ok).toBe(true)
  if (!runtime.ok) throw new Error('expected runtime grant')
  expect(await verifier.accept(signer.sign({ ...snapshot, sequence: 2, artifacts: [] }))).toBe(true)
  expect(broker.domAccess(identity, 'manager.content').authorized).toBe(false)
  expect(runtime.value.isCurrent()).toBe(false)
  verifier.close()
  broker.dispose()
})

it('signs only artifacts independently confirmed by the owner for this renderer', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-09-01T00:00:00Z'))
  const signer = createCertifiedWebSigner()
  const scope = { rendererId: 'a'.repeat(64), profileId: 'work', ownerGeneration: 'owner-1' }
  const controller = new AbortController(), alias = `https://renderer.cordisx.invalid/plugin/${'b'.repeat(64)}`
  const context = { ...scope, admitted: true, signal: controller.signal }
  const integrity = `sha256:${'c'.repeat(64)}` as const
  const evidence = {
    identity: { id: 'plugin', source: alias },
    ownerIdentity: { id: 'plugin', source: 'https://example.test/plugin' },
    artifact: { version: '1.0.0', integrity },
    policyOnly: false,
  }
  let trusted = true, current = true, includeCandidate = false, candidateCurrent = true
  const candidateAlias = `https://renderer.cordisx.invalid/plugin/${'d'.repeat(64)}`
  const channel = createServiceRendererCertified({
    bootstrap: {
      permissionAccess: {
        certifiedCandidateIds: () => ['plugin'],
        candidateCertification: async () =>
          includeCandidate
            ? [{
              alias: candidateAlias,
              target: { source: 'https://example.test/candidate', pluginId: 'candidate', version: '2.0.0', integrity },
              current: () => candidateCurrent,
            }]
            : undefined,
        evidence: () => evidence,
        isCurrentEvidence: () => current,
      },
    } as never,
    signer,
    lookup: async value => trusted ? exactCertification(value) : undefined,
  })
  const result = await channel.prepare(JSON.stringify({ requestId: 'one' }), context).dispatch()
  expect(result).toMatchObject({
    ok: true,
    value: {
      snapshot: {
        artifacts: [{
          alias,
          reference: {
            pluginId: 'plugin',
            version: '1.0.0',
            integrity,
          },
        }],
      },
    },
  })
  includeCandidate = true
  const candidate = await channel.prepare(JSON.stringify({ requestId: 'candidate' }), context).dispatch()
  expect(candidate).toMatchObject({
    value: {
      snapshot: {
        artifacts: [
          { alias, reference: { pluginId: 'plugin' } },
          { alias: candidateAlias, reference: { pluginId: 'candidate', version: '2.0.0' } },
        ],
      },
    },
  })
  candidateCurrent = false
  await expect(channel.prepare(JSON.stringify({ requestId: 'stale-candidate' }), context).dispatch()).rejects.toThrow()
  includeCandidate = false
  trusted = false
  const revoked = await channel.prepare(JSON.stringify({ requestId: 'two' }), context).dispatch()
  expect(revoked).toMatchObject({ value: { snapshot: { sequence: 3, artifacts: [] } } })
  current = false
  const stale = await channel.prepare(JSON.stringify({ requestId: 'three' }), context).dispatch()
  expect(stale).toMatchObject({ value: { snapshot: { sequence: 4, artifacts: [] } } })
  controller.abort()
})

it('verifies ECDSA P-256 snapshots without crypto.subtle on plain-HTTP LAN origins', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  vi.setSystemTime(new Date('2026-09-01T00:00:00Z'))
  const signer = createCertifiedWebSigner()
  const scope = { rendererId: 'a'.repeat(64), profileId: 'work', ownerGeneration: 'owner-1' }
  const snapshot = {
    contract: 'cordisx.certified-web-snapshot/v1' as const,
    ...scope,
    sequence: 1,
    issuedAt: Date.now(),
    expiresAt: Date.now() + 120_000,
    artifacts: [{
      alias: `https://renderer.cordisx.invalid/plugin/${'b'.repeat(64)}`,
      reference: {
        kind: 'host-verified-certified-artifact' as const,
        pluginId: 'conversations',
        version: '1.0.3-local.16',
        integrity: `sha256:${'c'.repeat(64)}` as const,
        fingerprint: `sha256:${'d'.repeat(64)}` as const,
        revision: '2026-08-30T00:00:00Z',
        expiresAt: '2026-09-30T00:00:00Z',
      },
    }],
  }
  const sink = { replace: vi.fn(), clear: vi.fn() }
  const verifier = await createCertifiedWebVerifier({
    crypto: undefined,
    publicKey: signer.publicKey as JsonWebKey,
    scope,
    sink,
  })
  const signed = signer.sign(snapshot)
  expect(await verifier.accept({ ...signed, snapshot: { ...snapshot, profileId: 'tampered' } })).toBe(false)
  const flippedSig = signed.signature[0] === 'A' ? `B${signed.signature.slice(1)}` : `A${signed.signature.slice(1)}`
  expect(await verifier.accept({ ...signed, signature: flippedSig })).toBe(false)
  expect(await verifier.accept(signed)).toBe(true)
  expect(sink.replace).toHaveBeenCalledOnce()
  verifier.close()
})

it('awaits initial and post-expiry certified Web snapshots before prompting tasks.content.read', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  vi.setSystemTime(new Date('2026-09-01T00:00:00Z'))
  const signer = createCertifiedWebSigner()
  const scope = { rendererId: 'a'.repeat(64), profileId: 'default', ownerGeneration: 'owner-1' }
  const alias = `https://renderer.cordisx.invalid/plugin/${'e'.repeat(64)}`
  const identity = { source: alias, id: 'conversations' }
  const integrity = `sha256:${'f'.repeat(64)}` as const
  let sequence = 0
  let bindingCalls = 0
  const listeners = new Map<string, Set<() => void>>()
  let visibilityState: DocumentVisibilityState = 'visible'
  const mockDoc = {
    get visibilityState() {
      return visibilityState
    },
    addEventListener(type: string, fn: () => void) {
      const set = listeners.get(`doc:${type}`) ?? new Set()
      set.add(fn)
      listeners.set(`doc:${type}`, set)
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(`doc:${type}`)?.delete(fn)
    },
  }
  const mockWindow = {
    crypto: { getRandomValues: webcrypto.getRandomValues.bind(webcrypto) } as unknown as Crypto,
    document: mockDoc as unknown as Document,
    addEventListener(type: string, fn: () => void) {
      const set = listeners.get(`win:${type}`) ?? new Set()
      set.add(fn)
      listeners.set(`win:${type}`, set)
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(`win:${type}`)?.delete(fn)
    },
  }
  const sync = await createStandaloneCertifiedSync({
    window: mockWindow,
    publicKey: signer.publicKey,
    scope,
    requestBinding: async requestId => {
      bindingCalls++
      const now = Date.now()
      return {
        requestId,
        ok: true,
        value: signer.sign({
          contract: 'cordisx.certified-web-snapshot/v1',
          ...scope,
          sequence: ++sequence,
          issuedAt: now,
          expiresAt: now + 120_000,
          artifacts: [{
            alias,
            reference: {
              kind: 'host-verified-certified-artifact',
              pluginId: 'conversations',
              version: '1.0.3-local.16',
              integrity,
              fingerprint: `sha256:${'d'.repeat(64)}`,
              revision: '2026-08-30T00:00:00Z',
              expiresAt: '2026-09-30T00:00:00Z',
            },
          }],
        }),
      }
    },
  })
  let prompts = 0
  const broker = new PermissionBroker(
    new MemoryPermissionPolicyStore(),
    {
      request: async () => {
        prompts++
        return 'deny'
      },
    },
    () => new Date(),
    5_000,
    'default',
    'owner-1',
    undefined,
    undefined,
    {
      request: async () => {
        prompts++
        return undefined
      },
    },
  )
  sync.registerAdopter({
    replace: snapshot => broker.replaceCertifiedWebSnapshot(snapshot),
    clear: () => broker.clearCertifiedWebSnapshot(),
    bindRefresh: refresh => broker.bindCertifiedWebRefresh(refresh),
  })
  const manifest = normalizePluginManifestV13({
    $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V13,
    schemaVersion: 13,
    id: 'conversations',
    services: [],
    capabilities: [
      { name: 'tasks.catalog.read', required: false, scope: {} },
      { name: 'tasks.content.read', required: false, scope: { runtime: 'exact-request' } },
    ],
  }, 'conversations')
  broker.register(
    identity,
    manifest,
    { pluginId: 'conversations', moduleGeneration: 'conv-gen-1' },
    undefined,
    { version: '1.0.3-local.16', integrity },
  )

  // 1. Pre-admission startup race: plugin calls listTasks + readTask BEFORE startAfterAdmission()!
  const session = { providerId: 'fm-aiden', remoteSessionId: '01a2697a-fa07-7880-92c1-8d766741171a' }
  const earlyCatalog = broker.authorize(identity, 'tasks.catalog.read', {})
  const earlyRead = broker.authorize(identity, 'tasks.content.read', { providerId: 'fm-aiden', session })
  await sync.startAfterAdmission()
  await expect(earlyCatalog).resolves.toMatchObject({ ok: true })
  await expect(earlyRead).resolves.toMatchObject({ ok: true })
  expect(prompts).toBe(0)
  expect(bindingCalls).toBe(1)

  // 2. Simulate background-tab throttling / sleep expiring the 120s snapshot lease without interval firing
  vi.setSystemTime(new Date(Date.now() + 125_000))
  broker.clearCertifiedWebSnapshot()
  const postSleepRead = await broker.authorize(identity, 'tasks.content.read', { providerId: 'fm-aiden', session })
  expect(postSleepRead.ok).toBe(true)
  expect(prompts).toBe(0)
  expect(bindingCalls).toBe(2)

  // 3. Visibility restore triggers proactive refresh
  visibilityState = 'visible'
  for (const fn of listeners.get('doc:visibilitychange') ?? []) fn()
  await Promise.resolve()
  expect(bindingCalls).toBe(3)

  sync.close()
  broker.dispose()
})
