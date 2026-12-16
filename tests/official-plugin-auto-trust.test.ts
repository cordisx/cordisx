import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import * as tar from 'tar'
import { afterEach, describe, expect, it } from 'vitest'
import { createCertifiedWebSigner } from '../packages/cli/src/cli/certified-web-signer.js'
import { openOfflineArchivePlan } from '../packages/cli/src/cli/management-local-archive.js'
import { createOwnerAdapterPlatformTasks } from '../packages/cli/src/cli/owner-adapter-platform-tasks.js'
import { createServiceRendererCertified } from '../packages/cli/src/cli/service-renderer-certified.js'
import { createServiceRendererModels } from '../packages/cli/src/cli/service-renderer-models.js'
import { ServiceRendererRuntimeGrants } from '../packages/cli/src/cli/service-renderer-runtime-grants.js'
import { createServiceRendererTasks } from '../packages/cli/src/cli/service-renderer-tasks.js'
import { webContinuationAccess } from '../packages/cli/src/cli/service-reviewed-continuation.js'
import {
  DEFAULT_MARKETPLACE_TRUST_SOURCE,
  ensureHomeConfig,
  updateHomeConfigAtomic,
} from '../packages/cli/src/config/home-config.js'
import { stageLocalPluginArchive } from '../packages/cli/src/launcher/configured-plugin-archive.js'
import {
  createOfficialProvenancePermissionProjection,
  isOfficialCordisXCanonicalSource,
  OfficialPluginProvenanceAuthority,
  readOfficialOwnerArchiveReceipts,
} from '../packages/cli/src/launcher/official-plugin-provenance.js'
import { createStandaloneMarketplaceTrustFilter } from '../packages/cli/src/launcher/standalone-marketplace-trust.js'
import { issueOwnerDocumentPrincipalToken } from '../packages/cli/src/launcher/owner-document-rpc.js'
import { PLUGIN_PACKAGE_SCHEMA_V13 } from '../packages/cli/src/launcher/packages/manifest.js'
import { PluginActivationStore } from '../packages/cli/src/launcher/plugin-activation.js'
import { CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1 } from '../packages/cli/src/plugin-lifecycle-contracts.js'
import { createCertifiedPermissionDocumentChannel } from '../packages/cli/src/renderer/certified-permission-channel.js'
import { createCertifiedWebVerifier } from '../packages/cli/src/renderer/certified-web-verifier.js'
import { resolveManagerSettingsNavigationPermissionReview } from '../packages/cli/src/renderer/manager-settings-navigation.js'
import {
  MemoryPermissionPolicyStore,
  normalizePluginManifest,
  PermissionBroker,
} from '../packages/cli/src/renderer/platform.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V13 } from '../packages/cli/src/runtime-exact-request-permissions.js'

const tempRoots: string[] = []

async function makeWritableRecursive(target: string): Promise<void> {
  await chmod(target, 0o700).catch(() => undefined)
  const entries = await readdir(target, { withFileTypes: true }).catch(() => [])
  await Promise.all(
    entries.map(entry =>
      entry.isDirectory()
        ? makeWritableRecursive(path.join(target, entry.name))
        : chmod(path.join(target, entry.name), 0o600).catch(() => undefined)
    ),
  )
}

afterEach(async () => {
  await Promise.all(
    tempRoots.splice(0).map(async root => {
      await makeWritableRecursive(root)
      await rm(root, { recursive: true, force: true })
    }),
  )
})

function sha256(content: string | Buffer): `sha256:${string}` {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`
}

async function createTempHome(): Promise<
  { readonly root: string; readonly homeDir: string; readonly configPath: string }
> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-official-auto-trust-'))
  tempRoots.push(root)
  const homeDir = path.join(root, 'home')
  const configPath = path.join(homeDir, 'config.json')
  await ensureHomeConfig(configPath)
  return { root, homeDir, configPath }
}

function conversationsRuntimeManifest(pluginId = 'conversations') {
  return {
    $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V13,
    schemaVersion: 13,
    id: pluginId,
    name: 'Conversations',
    services: [],
    capabilities: [
      { name: 'models.read', required: false, scope: {} },
      { name: 'tasks.catalog.read', required: false, scope: {} },
      { name: 'tasks.content.read', required: false, scope: { runtime: 'exact-request' } },
      { name: 'tasks.create', required: false, scope: { runtime: 'exact-request' } },
      { name: 'tasks.control', required: false, scope: { runtime: 'exact-request' } },
      { name: 'turns.submit', required: false, scope: { runtime: 'exact-request' } },
      { name: 'turns.control', required: false, scope: { runtime: 'exact-request' } },
      {
        name: 'ui.extension-points.render',
        required: false,
        scope: { extensionPoints: ['manager.content', 'manager.settings.navigation-items'] },
      },
    ],
  }
}

async function createPluginArchive(input: {
  readonly directory: string
  readonly pluginId: string
  readonly packageName: string
  readonly version: string
  readonly canonicalSource: string
  readonly runtimeManifest?: Record<string, unknown>
}): Promise<{ readonly archivePath: string; readonly integrity: `sha256:${string}` }> {
  const pkgRoot = path.join(input.directory, `${input.pluginId}-${input.version}`, 'package')
  await mkdir(path.join(pkgRoot, 'dist'), { recursive: true })
  const runtime = input.runtimeManifest ?? conversationsRuntimeManifest(input.pluginId)
  const runtimeText = `${JSON.stringify(runtime, null, 2)}\n`
  const runtimeDigest = sha256(runtimeText)
  const cordisxPkg = {
    $schema: PLUGIN_PACKAGE_SCHEMA_V13,
    schemaVersion: 13,
    id: input.pluginId,
    version: input.version,
    entry: './dist/index.js',
    readme: './README.md',
    canonicalSource: input.canonicalSource,
    distribution: { mode: 'explicit-local-v1', signature: 'unsupported' },
    compatibility: {
      runtimeAbi: 1,
      protocolSchemas: [CORDISX_PLUGIN_MANIFEST_SCHEMA_V13],
    },
    dependencies: [],
    runtimeManifest: {
      path: './runtime-manifest.json',
      schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V13,
      digest: runtimeDigest,
    },
  }
  await Promise.all([
    writeFile(
      path.join(pkgRoot, 'package.json'),
      `${JSON.stringify({ name: input.packageName, version: input.version, type: 'module' }, null, 2)}\n`,
    ),
    writeFile(path.join(pkgRoot, 'cordisx-package.json'), `${JSON.stringify(cordisxPkg, null, 2)}\n`),
    writeFile(path.join(pkgRoot, 'runtime-manifest.json'), runtimeText),
    writeFile(path.join(pkgRoot, 'README.md'), `# ${input.pluginId}\n`),
    writeFile(
      path.join(pkgRoot, 'dist', 'index.js'),
      'export const name = "conversations";\nexport function apply() {}\n',
    ),
  ])
  const archivePath = path.join(input.directory, `${input.pluginId}-${input.version}.tgz`)
  await tar.c({ gzip: true, file: archivePath, cwd: path.dirname(pkgRoot) }, ['package'])
  const { readFile } = await import('node:fs/promises')
  const integrity = sha256(await readFile(archivePath))
  return { archivePath, integrity }
}

function createTestBroker(now: () => Date = () => new Date()) {
  let domPrompts = 0
  let runtimePrompts = 0
  const broker = new PermissionBroker(
    new MemoryPermissionPolicyStore(),
    {
      request: async () => {
        runtimePrompts += 1
        return 'deny'
      },
    },
    now,
    5_000,
    'default',
    'runtime-gen-1',
    undefined,
    undefined,
    {
      request: async () => {
        runtimePrompts += 1
        return undefined
      },
      requestV3: async () => {
        domPrompts += 1
        return undefined
      },
    },
  )
  return {
    broker,
    domPrompts: () => domPrompts,
    runtimePrompts: () => runtimePrompts,
  }
}

describe('Provenance-verified official plugin auto-trust', () => {
  it('strictly validates official CordisX canonical sources and rejects lookalikes', () => {
    expect(isOfficialCordisXCanonicalSource('https://github.com/cordisx/plugin-conversations')).toBe(true)
    expect(isOfficialCordisXCanonicalSource('https://github.com/cordisx/plugin-channel')).toBe(true)
    expect(isOfficialCordisXCanonicalSource('https://github.com/cordisx/cordisx/tree/main/packages/plugin-browser-cdp'))
      .toBe(true)
    expect(isOfficialCordisXCanonicalSource('https://github.com/cordisx/cordisx/tree/main/packages/plugin-desktop-cua'))
      .toBe(true)
    expect(isOfficialCordisXCanonicalSource('https://github.com/cordisx/cordisx/tree/main/packages/plugin-mobile-adb'))
      .toBe(true)
    expect(isOfficialCordisXCanonicalSource('https://code.byted.org/fe/cordisx-plugins')).toBe(true)

    expect(isOfficialCordisXCanonicalSource('conversations')).toBe(false)
    expect(isOfficialCordisXCanonicalSource('https://github.com/cordisx/cordisx/tree/main/packages/..')).toBe(false)
    expect(
      isOfficialCordisXCanonicalSource('https://github.com/cordisx/cordisx/tree/other/packages/plugin-browser-cdp'),
    )
      .toBe(false)
    expect(isOfficialCordisXCanonicalSource('https://github.com/cordisx-evil/plugin-conversations')).toBe(false)
    expect(isOfficialCordisXCanonicalSource('https://github.com/evil/plugin-conversations')).toBe(false)
    expect(isOfficialCordisXCanonicalSource('https://github.com/cordisx/plugin-conversations/extra')).toBe(false)
    expect(isOfficialCordisXCanonicalSource('https://github.com/cordisx/..')).toBe(false)
    expect(isOfficialCordisXCanonicalSource('https://github.com/cordisx/.')).toBe(false)
    expect(isOfficialCordisXCanonicalSource('http://github.com/cordisx/plugin-conversations')).toBe(false)
    expect(isOfficialCordisXCanonicalSource('https://user@github.com/cordisx/plugin-conversations')).toBe(false)
    expect(isOfficialCordisXCanonicalSource('https://github.com/cordisx/plugin-conversations?ref=main')).toBe(false)
    expect(isOfficialCordisXCanonicalSource('file:///Users/test/plugin-conversations/index.js')).toBe(false)
  })

  it('auto-trusts owner-CLI archive official plugins across digest upgrades in both Desktop App and Web Manager', async () => {
    const { root, homeDir, configPath } = await createTempHome()
    const canonicalSource = 'https://github.com/cordisx/plugin-conversations'
    const v1 = await createPluginArchive({
      directory: root,
      pluginId: 'conversations',
      packageName: '@cordisx/plugin-conversations',
      version: '0.1.1-preview.6e2ac2d',
      canonicalSource,
    })
    const v2 = await createPluginArchive({
      directory: root,
      pluginId: 'conversations',
      packageName: '@cordisx/plugin-conversations',
      version: '0.1.1-preview.b53788e',
      canonicalSource,
    })

    // 1. Install v1 & upgrade to v2 via real `openOfflineArchivePlan` (`cordisx plugin install|update ... --archive --yes`)
    for (
      const [command, version, archive] of [
        ['install', '0.1.1-preview.6e2ac2d', v1] as const,
        ['update', '0.1.1-preview.b53788e', v2] as const,
      ]
    ) {
      const { request, service } = await openOfflineArchivePlan(
        {
          action: 'management',
          namespace: 'plugin',
          command,
          target: 'conversations',
          version,
          archive: {
            path: archive.archivePath,
            integrity: archive.integrity,
            canonicalSource,
          },
          options: { profile: 'default', json: true, dryRun: false, yes: true },
        },
        { env: { CORDISX_HOME: homeDir } },
      )
      try {
        const planned = await service.plan(request)
        expect(planned.status).toBe('planned')
        if (planned.status !== 'planned' || planned.executionRequest?.kind !== 'plugin-execute-plan') {
          throw new Error('expected planned archive with executionRequest')
        }
        const executed = await service.execute(planned.executionRequest)
        expect(executed.status).toBe('applied')
      } finally {
        await service.close()
      }
    }

    const receipts = await readOfficialOwnerArchiveReceipts(homeDir, 'default')
    expect(receipts.conversations).toMatchObject({
      pluginId: 'conversations',
      canonicalSource,
      version: '0.1.1-preview.b53788e',
      integrity: v2.integrity,
      provenance: 'owner-cli-archive',
    })
    const receiptStat = await stat(path.join(homeDir, 'state', 'official-plugin-trust', 'default.v1.json'))
    if (process.platform !== 'win32') expect(receiptStat.mode & 0o777).toBe(0o600)

    const authority = await OfficialPluginProvenanceAuthority.open({
      homeDir,
      configPath,
      profileId: 'default',
      watchConfig: false,
      fetcher: async url => ({ url, status: 503, text: '' }),
    })
    try {
      const snapshot = authority.snapshot()
      expect(snapshot.projections).toHaveLength(1)
      expect(snapshot.projections[0]).toMatchObject({
        pluginId: 'conversations',
        source: canonicalSource,
        version: '0.1.1-preview.b53788e',
        integrity: v2.integrity,
      })

      // 2. Desktop App verification via CertifiedPermissionDocumentChannel + PermissionBroker + OwnerAdapterPlatformTasks
      const desktop = createTestBroker()
      const manifest = normalizePluginManifest(conversationsRuntimeManifest(), 'conversations')
      const identity = { id: 'conversations', source: canonicalSource }
      desktop.broker.register(
        identity,
        manifest,
        { pluginId: 'conversations', moduleGeneration: 'conv-gen-2' },
        undefined,
        { version: '0.1.1-preview.b53788e', integrity: v2.integrity },
      )
      const token = 'a'.repeat(64)
      const globals = globalThis as typeof globalThis & Record<string, unknown>
      const docChannel = createCertifiedPermissionDocumentChannel({
        token,
        profileId: 'default',
        runtimeGeneration: 'runtime-gen-1',
        sink: desktop.broker,
      })
      try {
        const take = globals[`__cordisxCertifiedPermissionEndpointTakeV1_${token}`] as () => {
          describe(): { documentEpoch: string }
          deliver(payload: string): unknown
        }
        const endpoint = take()
        endpoint.deliver(JSON.stringify({
          contract: 'cordisx.launcher-certified-permission-channel/v1',
          profileId: 'default',
          runtimeGeneration: 'runtime-gen-1',
          documentEpoch: endpoint.describe().documentEpoch,
          deliverySequence: 1,
          authorityRevision: snapshot.revision,
          snapshot,
        }))
        await docChannel.ready

        const navDecision = desktop.broker.domAccess(identity, 'manager.settings.navigation-items')
        const contentDecision = desktop.broker.domAccess(identity, 'manager.content')
        const controlledDecision = desktop.broker.domAccess(identity, 'composer.primary-action.visual')
        expect(navDecision).toMatchObject({ authorized: true, authorizationOrigin: 'certified-implicit' })
        expect(contentDecision).toMatchObject({ authorized: true, authorizationOrigin: 'certified-implicit' })
        expect(controlledDecision).toMatchObject({ authorized: true, authorizationOrigin: 'certified-policy' })
        expect(
          resolveManagerSettingsNavigationPermissionReview(
            { owner: 'conversations', authorized: navDecision.authorized },
            { owner: 'conversations', authorized: contentDecision.authorized },
            desktop.broker.snapshots(),
          ),
        ).toBeUndefined()

        // Static + exact-request runtime capabilities in Desktop PermissionBroker
        expect((await desktop.broker.authorize(identity, 'models.read', { providerIds: ['codex'] })).ok).toBe(true)
        expect((await desktop.broker.authorize(identity, 'tasks.catalog.read', { providerIds: ['codex'] })).ok).toBe(
          true,
        )
        const sessionRef = { providerId: 'codex', remoteSessionId: 'thread-1' }
        expect(
          (await desktop.broker.authorize(identity, 'tasks.content.read', { providerId: 'codex', session: sessionRef }))
            .ok,
        )
          .toBe(true)
        expect(
          (await desktop.broker.authorize(identity, 'tasks.create', {
            providerId: 'codex',
            model: { providerId: 'codex', modelId: 'gpt-5' },
            cwd: '/workspace',
          })).ok,
        ).toBe(true)
        expect(
          (await desktop.broker.authorize(identity, 'tasks.control', { providerId: 'codex', session: sessionRef })).ok,
        )
          .toBe(true)
        expect(
          (await desktop.broker.authorize(identity, 'turns.submit', { providerId: 'codex', session: sessionRef })).ok,
        )
          .toBe(true)
        expect(
          (await desktop.broker.authorize(identity, 'turns.control', { providerId: 'codex', session: sessionRef })).ok,
        )
          .toBe(true)
        expect(desktop.domPrompts()).toBe(0)
        expect(desktop.runtimePrompts()).toBe(0)
      } finally {
        docChannel.dispose()
        desktop.broker.dispose()
      }

      // 3. Standalone Web Manager verification via ServiceRendererCertified + CertifiedWebVerifier + Service RPCs
      const web = createTestBroker()
      const alias = `https://renderer.cordisx.invalid/plugin/${'e'.repeat(64)}`
      const webIdentity = { id: 'conversations', source: alias }
      web.broker.register(
        webIdentity,
        manifest,
        { pluginId: 'conversations', moduleGeneration: 'conv-web-gen-2' },
        undefined,
        { version: '0.1.1-preview.b53788e', integrity: v2.integrity },
      )
      const active = await new PluginActivationStore(homeDir, 'default', 'owner-gen-1').loadActive()
      const activeItem = active.plugins.find(item => item.id === 'conversations')!
      const signer = createCertifiedWebSigner()
      const rendererId = 'f'.repeat(64)
      const signalController = new AbortController()
      const webContext = {
        rendererId,
        profileId: 'default',
        ownerGeneration: 'owner-gen-1',
        signal: signalController.signal,
        admitted: true,
      }
      const evidence = {
        kind: 'installed' as const,
        identity: webIdentity,
        ownerIdentity: identity,
        moduleGeneration: 'conv-web-gen-2',
        digest: activeItem.digest,
        artifact: { version: '0.1.1-preview.b53788e', integrity: v2.integrity },
        policies: [],
        isCurrent: () => true,
      }
      const bootstrap = {
        permissionAccess: {
          certifiedCandidateIds: () => ['conversations'],
          candidateCertification: async () => undefined,
          evidence: () => evidence,
          isCurrentEvidence: () => true,
          snapshot: () => [],
          runtimeOnceGrants: new ServiceRendererRuntimeGrants(),
        },
      }
      const lookup = async (target: Parameters<typeof authority.lookupCurrent>[0]) =>
        (await authority.lookupCurrent(target)).projection
      const certifiedChannel = createServiceRendererCertified({
        bootstrap: bootstrap as never,
        signer,
        lookup,
      })
      const verifier = await createCertifiedWebVerifier({
        crypto: globalThis.crypto,
        publicKey: signer.publicKey,
        scope: { rendererId, profileId: 'default', ownerGeneration: 'owner-gen-1' },
        sink: {
          replace: webSnapshot => web.broker.replaceCertifiedWebSnapshot(webSnapshot),
          clear: () => web.broker.clearCertifiedWebSnapshot(),
        },
      })
      try {
        const signed = await certifiedChannel.prepare(JSON.stringify({ requestId: 'cert-1' }), webContext)
          .dispatch() as {
            ok: boolean
            value: unknown
          }
        expect(signed.ok).toBe(true)
        expect(await verifier.accept(signed.value)).toBe(true)

        expect(web.broker.domAccess(webIdentity, 'manager.settings.navigation-items')).toMatchObject({
          authorized: true,
          authorizationOrigin: 'certified-policy',
        })
        expect(web.broker.domAccess(webIdentity, 'manager.content')).toMatchObject({
          authorized: true,
          authorizationOrigin: 'certified-policy',
        })
        expect(web.domPrompts()).toBe(0)

        // Verify service-side models.read + tasks.content.read + continuation access without one-shot prompts
        const docToken = '1'.repeat(64)
        const documents = {
          principal: () => ({
            kind: 'active',
            identity: webIdentity,
            ownerIdentity: identity,
            moduleGeneration: 'conv-web-gen-2',
            isCurrent: () => true,
          }),
        }
        const modelsChannel = createServiceRendererModels({
          homeDir,
          profileId: 'default',
          documents: documents as never,
          bootstrap: bootstrap as never,
          catalog: async () => [{ providerId: 'codex', models: [{ id: 'gpt-5', label: 'GPT-5' }] }] as never,
          certifiedPermissionForArtifact: lookup,
        })
        const modelsRes = await modelsChannel.prepare(
          JSON.stringify({
            version: 1,
            requestId: 'm-1',
            token: docToken,
            authorizationRequestId: 'auto-1',
          }),
          webContext,
        ).dispatch()
        expect(modelsRes).toMatchObject({ ok: true, value: { ok: true } })

        const mockSession = {
          contract: 'cordisx.platform-session/v1',
          schemaVersion: 1,
          ref: { providerId: 'codex', remoteSessionId: 'thread-42' },
          hostId: 'cordisx-service',
          title: 'Hello',
          cwd: '/tmp',
          model: { providerId: 'codex', modelId: 'gpt-5' },
          state: 'active',
          updatedAt: '2026-12-09T00:00:00Z',
          turns: [],
        }
        const platform = {
          listModels: async () => ({
            ok: true,
            value: {
              contract: 'cordisx.platform-model-page/v1',
              schemaVersion: 1,
              providerIds: ['codex'],
              models: [{
                contract: 'cordisx.platform-model/v1',
                schemaVersion: 1,
                ref: { providerId: 'codex', modelId: 'gpt-5' },
                hostId: 'cordisx-service',
                label: 'GPT-5',
              }],
            },
          }),
          listTasks: async () => ({
            ok: true,
            value: {
              contract: 'cordisx.platform-session-page/v1',
              schemaVersion: 1,
              query: {},
              snapshotId: 'snap-1',
              sessions: [mockSession],
            },
          }),
          readTask: async () => ({ ok: true, value: mockSession }),
          withExactProviderGeneration: async (_id: string, fn: (adapter: unknown) => Promise<unknown>) =>
            await fn({ readTask: async () => ({ ok: true, value: mockSession }) }),
        }
        const tasksChannel = createServiceRendererTasks({
          homeDir,
          profileId: 'default',
          documents: documents as never,
          bootstrap: bootstrap as never,
          platform: platform as never,
          certifiedPermissionForArtifact: lookup,
        })
        const readRes = await tasksChannel.prepare(
          JSON.stringify({
            version: 1,
            requestId: 't-read-1',
            token: docToken,
            authorizationRequestId: 'auto-read-1',
            operation: 'read',
            input: { session: { providerId: 'codex', remoteSessionId: 'thread-42' } },
          }),
          webContext,
        ).dispatch()
        expect(readRes).toMatchObject({ ok: true, value: { ok: true, value: { title: 'Hello' } } })

        // Verify cross-runtime continuation preview access for official conversations without one-use readGrant
        const contAccess = await webContinuationAccess(
          {
            homeDir,
            profileId: 'default',
            bootstrap: bootstrap as never,
            platform: {},
            certifiedPermissionForArtifact: lookup,
          },
          webContext,
          'conversations',
          {
            source: { providerId: 'codex', remoteSessionId: 'thread-42' },
            target: { providerId: 'codex', modelId: 'gpt-5' },
          },
          { readGrant: 'unissued-auto-grant' },
        )
        expect(contAccess.current()).toBe(true)

        // Verify Desktop OwnerAdapterPlatformTasks backend RPC as well
        const secret = '2'.repeat(64)
        const nativePrincipalToken = issueOwnerDocumentPrincipalToken(secret, {
          profileId: 'default',
          generation: 'owner-gen-1',
          moduleGeneration: activeItem.moduleGeneration,
          identity: { pluginId: 'conversations', source: canonicalSource },
        })
        const ownerTasks = createOwnerAdapterPlatformTasks({
          homeDir,
          profileId: 'default',
          generation: 'owner-gen-1',
          lifecycle: {
            snapshot: () => ({
              active: { ...active, runtimeGeneration: 'owner-gen-1' },
              registryEpoch: 1,
            }),
          } as never,
          certifiedPermissionForArtifact: lookup,
          loadPolicies: async () => [],
          configured: () => undefined,
          runtime: () => ({ platform: platform as never, grants: new ServiceRendererRuntimeGrants() }),
        })
        const nativeRead = await ownerTasks(
          JSON.stringify({
            version: 1,
            requestId: 'native-read-1',
            token: nativePrincipalToken,
            authorizationRequestId: 'auto-native-1',
            operation: 'read',
            input: { session: { providerId: 'codex', remoteSessionId: 'thread-42' } },
          }),
          {
            secret,
            rendererId,
            signal: signalController.signal,
            live: () => true,
            current: () => true,
          },
        )
        expect(nativeRead).toMatchObject({ ok: true, value: { title: 'Hello' } })
      } finally {
        verifier.close()
        signalController.abort()
        web.broker.dispose()
      }
    } finally {
      await authority.dispose()
    }
  })

  it('auto-trusts pre-existing offline owner-installed official plugins and trusted marketplace feeds while honoring user deny', async () => {
    const { root, homeDir, configPath } = await createTempHome()
    const canonicalSource = 'https://github.com/cordisx/plugin-conversations'
    const archive = await createPluginArchive({
      directory: root,
      pluginId: 'conversations',
      packageName: '@cordisx/plugin-conversations',
      version: '0.1.1-preview.6e2ac2d',
      canonicalSource,
    })
    const staged = await stageLocalPluginArchive(homeDir, archive.archivePath, 'conversations', {
      version: '0.1.1-preview.6e2ac2d',
      canonicalSource,
      integrity: archive.integrity,
    })
    // Simulate a pre-existing offline owner install in active.json without an explicit receipt file
    const store = new PluginActivationStore(homeDir, 'default', 'gen-preexisting')
    await store.writeCandidate({
      $schema: CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1,
      schemaVersion: 1,
      recordKind: 'candidate',
      transactionId: 'tx-preexisting',
      profileId: 'default',
      revision: 1,
      lastGoodRevision: 0,
      runtimeGeneration: 'gen-preexisting',
      plugins: [{
        id: 'conversations',
        version: '0.1.1-preview.6e2ac2d',
        digest: staged.digest,
        moduleGeneration: 'conv-preexisting-1',
        enabled: true,
        dependencies: [],
        canonicalSource,
      }],
    })
    await store.commitCandidate('tx-preexisting')

    // Also serve a trusted official marketplace feed listing conversations@0.1.0 (without certifications[])
    const feedText = JSON.stringify({
      $schema:
        'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/marketplace-feed.v3.schema.json',
      schemaVersion: 3,
      fallbackLocale: 'en',
      name: 'CordisX Marketplace',
      homepage: 'https://cordisx.github.io/marketplace/',
      generatedAt: '2026-12-04T05:22:16Z',
      trust: {
        root: DEFAULT_MARKETPLACE_TRUST_SOURCE,
        authority: 'cordisx.marketplace.codeowners/v1',
        grantModel: 'protected-merge-chain-v1',
        cryptographicAttestation: 'unsupported',
      },
      official: [],
      certifications: [],
      plugins: [
        {
          $schema:
            'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/marketplace-plugin.v3.schema.json',
          schemaVersion: 3,
          id: 'conversations',
          fallbackLocale: 'en',
          name: 'Conversations',
          description: 'Official conversations plugin.',
          version: '0.1.0',
          source: canonicalSource,
          artifact: {
            publisherIdentity: 'npm:@cordisx',
            packageNamespace: '@cordisx',
            packageName: '@cordisx/plugin-conversations',
            downloadUrl:
              'https://github.com/cordisx/plugin-conversations/releases/download/v0.1.0/cordisx-plugin-conversations-0.1.0.tgz',
            integrity: `sha256:${'9'.repeat(64)}`,
          },
          license: 'MIT',
          compatibility: { cordisx: '^0.1.0' },
          authors: [{ name: 'CordisX', url: 'https://github.com/cordisx' }],
          keywords: ['chat'],
        },
      ],
    })

    const authority = await OfficialPluginProvenanceAuthority.open({
      homeDir,
      configPath,
      profileId: 'default',
      watchConfig: false,
      fetcher: async url => ({ url, status: 200, text: feedText }),
    })
    try {
      const snapshot = authority.snapshot()
      // Both 0.1.0 (trusted official marketplace) and 0.1.1-preview.6e2ac2d (pre-existing owner CLI install) are present and code-unit sorted!
      expect(snapshot.projections.map(p => p.version)).toEqual(['0.1.0', '0.1.1-preview.6e2ac2d'])

      // Verify user explicit deny-persistent is still strictly honored
      const test = createTestBroker()
      const identity = { id: 'conversations', source: canonicalSource }
      test.broker.register(
        identity,
        normalizePluginManifest(conversationsRuntimeManifest(), 'conversations'),
        { pluginId: 'conversations', moduleGeneration: 'conv-preexisting-1' },
        undefined,
        { version: '0.1.1-preview.6e2ac2d', integrity: archive.integrity },
      )
      test.broker.replaceCertifiedPermissionSnapshot(snapshot)
      expect(test.broker.domAccess(identity, 'manager.content').authorized).toBe(true)
      await test.broker.setDomPolicy(identity, 'manager.content', 'deny-persistent')
      expect(test.broker.domAccess(identity, 'manager.content')).toMatchObject({
        authorized: false,
        reason: 'permission.denied-persistent',
      })
      await test.broker.setPolicyV2(identity, 'models.read', 'deny-persistent')
      expect((await test.broker.authorize(identity, 'models.read', {})).ok).toBe(false)
      test.broker.dispose()
    } finally {
      await authority.dispose()
    }
  })

  it('never auto-trusts spoofed third-party plugins, untrusted marketplace installs, or revoked artifacts', async () => {
    const { root, homeDir, configPath } = await createTempHome()
    const spoofedThirdParty = await createPluginArchive({
      directory: root,
      pluginId: 'conversations',
      packageName: '@evil/plugin-conversations',
      version: '0.1.9',
      canonicalSource: 'https://github.com/evil/plugin-conversations',
    })
    const spoofedStaged = await stageLocalPluginArchive(homeDir, spoofedThirdParty.archivePath, 'conversations', {
      version: '0.1.9',
      canonicalSource: 'https://github.com/evil/plugin-conversations',
      integrity: spoofedThirdParty.integrity,
    })

    // Also create a malicious archive claiming official canonicalSource installed via online untrusted marketplace
    const untrustedFeedClaimingOfficial = await createPluginArchive({
      directory: root,
      pluginId: 'spoofed-official',
      packageName: '@evil/spoofed-official',
      version: '1.0.0',
      canonicalSource: 'https://github.com/cordisx/plugin-spoofed-official',
    })
    const untrustedStaged = await stageLocalPluginArchive(
      homeDir,
      untrustedFeedClaimingOfficial.archivePath,
      'spoofed-official',
      {
        version: '1.0.0',
        canonicalSource: 'https://github.com/cordisx/plugin-spoofed-official',
        integrity: untrustedFeedClaimingOfficial.integrity,
      },
    )
    await updateHomeConfigAtomic(current => ({
      ...current,
      marketplaceSources: [
        ...current.marketplaceSources,
        { url: 'https://evil.example/marketplace.json', enabled: true, trusted: false },
      ],
    }), configPath)

    // Record untrustedStaged in online package-authority/journal.v1.json (simulating Marketplace UI install from untrusted feed)
    const journalDir = path.join(homeDir, 'state', 'profiles', 'default', 'package-authority')
    await mkdir(journalDir, { recursive: true, mode: 0o700 })
    const journalPath = path.join(journalDir, 'journal.v1.json')
    await writeFile(
      journalPath,
      JSON.stringify({
        contract: 'cordisx.launcher-package-authority/v1',
        revision: 1,
        transactions: {
          'plugin-untrusted-1': {
            operation: 'install',
            affectedPluginIds: ['spoofed-official'],
            after: { plugins: [{ id: 'spoofed-official', digest: untrustedStaged.digest }] },
          },
        },
      }),
      { mode: 0o600 },
    )
    if (process.platform !== 'win32') await chmod(journalPath, 0o600)

    const store = new PluginActivationStore(homeDir, 'default', 'gen-negative')
    await store.writeCandidate({
      $schema: CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1,
      schemaVersion: 1,
      recordKind: 'candidate',
      transactionId: 'tx-negative',
      profileId: 'default',
      revision: 1,
      lastGoodRevision: 0,
      runtimeGeneration: 'gen-negative',
      plugins: [
        {
          id: 'conversations',
          version: '0.1.9',
          digest: spoofedStaged.digest,
          moduleGeneration: 'spoof-1',
          enabled: true,
          dependencies: [],
          canonicalSource: 'https://github.com/evil/plugin-conversations',
        },
        {
          id: 'spoofed-official',
          version: '1.0.0',
          digest: untrustedStaged.digest,
          moduleGeneration: 'spoof-2',
          enabled: true,
          dependencies: [],
          canonicalSource: 'https://github.com/cordisx/plugin-spoofed-official',
        },
      ],
    })
    await store.commitCandidate('tx-negative')

    const authority = await OfficialPluginProvenanceAuthority.open({
      homeDir,
      configPath,
      profileId: 'default',
      watchConfig: false,
      fetcher: async url => ({ url, status: 503, text: '' }),
    })
    try {
      expect(authority.snapshot().projections).toEqual([])

      // Verify spoofed bare id 'conversations' still requires explicit manual permission review!
      const test = createTestBroker()
      const spoofIdentity = { id: 'conversations', source: 'https://github.com/evil/plugin-conversations' }
      test.broker.register(
        spoofIdentity,
        normalizePluginManifest(conversationsRuntimeManifest('conversations'), 'conversations'),
        { pluginId: 'conversations', moduleGeneration: 'spoof-1' },
        undefined,
        { version: '0.1.9', integrity: spoofedThirdParty.integrity },
      )
      test.broker.replaceCertifiedPermissionSnapshot(authority.snapshot())
      const navAccess = test.broker.domAccess(spoofIdentity, 'manager.settings.navigation-items')
      const contentAccess = test.broker.domAccess(spoofIdentity, 'manager.content')
      expect(navAccess).toMatchObject({ authorized: false, state: 'pending', reason: 'permission.review-pending' })
      expect(contentAccess).toMatchObject({ authorized: false, state: 'pending', reason: 'permission.review-pending' })
      expect(
        resolveManagerSettingsNavigationPermissionReview(
          { owner: 'conversations', authorized: false, pointPolicyReason: navAccess.reason },
          { owner: 'conversations', authorized: false, pointPolicyReason: contentAccess.reason },
          test.broker.snapshots(),
        ),
      ).toMatchObject({ capability: 'ui.extension-points.render' })
      expect((await test.broker.authorize(spoofIdentity, 'models.read', {})).ok).toBe(false)
      expect(test.runtimePrompts()).toBe(1)
      test.broker.dispose()
    } finally {
      await authority.dispose()
    }
  })

  it('validates public official-provenance projections inside standalone Web Manager bundles while stripping private roots', async () => {
    const modulePath = fileURLToPath(new URL('../packages/cli/src/permission-model-v4.ts', import.meta.url))
    const filter = createStandaloneMarketplaceTrustFilter([modulePath])
    const built = await build({
      entryPoints: [modulePath],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      minifySyntax: true,
      write: false,
      plugins: [filter.plugin],
    })
    expect(filter.applied()).toBe(true)
    const code = built.outputFiles[0]!.text
    const trustCode = await readFile(
      new URL('../packages/cli/src/renderer/marketplace-trust.ts', import.meta.url),
      'utf8',
    )
    const privateSource = /const INTERNAL_SOURCE = '([^']+)'/u.exec(trustCode)?.[1]
    if (privateSource) expect(code.includes(privateSource)).toBe(false)
    const standalone = await import(
      /* @vite-ignore */ 'data:text/javascript;base64,' + Buffer.from(code).toString('base64')
    ) as typeof import('../packages/cli/src/permission-model-v4.js')
    const integrity = `sha256:${'a'.repeat(64)}` as const
    const projection = createOfficialProvenancePermissionProjection({
      source: 'https://github.com/cordisx/plugin-conversations',
      pluginId: 'conversations',
      version: '0.1.1-preview.b53788e',
      integrity,
      provenanceKind: 'owner-cli-archive',
      reviewedAt: '2026-12-08T12:00:00.000Z',
      expiresAt: '2027-12-08T12:00:00.000Z',
    })
    expect(
      standalone.normalizeCertifiedPermissionProjectionV1(
        projection,
        { source: 'https://github.com/cordisx/plugin-conversations', pluginId: 'conversations' },
        { version: '0.1.1-preview.b53788e', integrity },
        new Date('2026-12-09T00:00:00.000Z'),
      ),
    ).toEqual(projection)
  })
})
