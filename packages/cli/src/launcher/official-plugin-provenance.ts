import { createHash, randomUUID } from 'node:crypto'
import { constants, type Stats, unwatchFile, watchFile } from 'node:fs'
import { chmod, lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import path from 'node:path'
import { loadHomeConfig, resolveHomeConfigMarketplaceSources } from '../config/home-config.js'
import {
  certifiedPermissionProjectionSource,
  CORDISX_CERTIFIED_PERMISSION_PROJECTION_SCHEMA_V1,
  type CordisXCertifiedPermissionProjectionV1,
} from '../permission-contracts.js'
import { normalizeCertifiedPermissionProjectionV1 } from '../permission-model-v4.js'
import { bundledPluginRoot } from './bundled-plugin.js'
import {
  type CertifiedPermissionSnapshotSource,
  LauncherMarketplaceCertifiedAuthority,
  type LauncherMarketplaceCertifiedAuthorityOptions,
} from './marketplace-certified-authority.js'
import { PluginActivationStore } from './plugin-activation.js'
import { loadStagedPluginPackage } from './plugin-package.js'
import {
  DirectPublisherGrantAuthority,
  DirectPublisherGrantStore,
  MacOSMachineIdentityProvider,
  StaticPublisherKeyRegistry,
} from './publisher-grants.js'

const RECEIPTS_CONTRACT = 'cordisx.official-plugin-trust-receipts/v1'
const AUTHORITY_STATE_CONTRACT = 'cordisx.official-plugin-provenance-authority/v1'
const OFFICIAL_INTERNAL_SOURCE = 'https://code.byted.org/fe/cordisx-plugins'
const OFFICIAL_GITHUB_SOURCE = /^https:\/\/github\.com\/cordisx\/(?!\.\.?$)[A-Za-z0-9_.-]+$/u
const OFFICIAL_MONOREPO_PACKAGE_SOURCE =
  /^https:\/\/github\.com\/cordisx\/cordisx\/tree\/main\/packages\/(?!\.\.?$)[A-Za-z0-9_.-]+$/u
const PROFILE_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/u
const PLUGIN_ID = /^[a-z0-9][a-z0-9._-]{0,95}$/u
const SEMVER =
  /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u
const DIGEST = /^sha256:[a-f0-9]{64}$/u
const MAX_JSON_BYTES = 16 * 1024 * 1024
const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1_000
const WATCH_INTERVAL_MS = 250

export type OfficialProvenanceKind =
  | 'trusted-marketplace'
  | 'owner-cli-archive'
  | 'publisher-grant'
  | 'bundled-official'

export interface OfficialOwnerArchiveReceiptV1 {
  readonly pluginId: string
  readonly canonicalSource: string
  readonly version: string
  readonly digest: `sha256:${string}`
  readonly integrity: `sha256:${string}`
  readonly provenance: 'owner-cli-archive'
  readonly recordedAt: string
}

export interface OfficialPluginProvenanceSnapshot {
  readonly revision: number
  readonly projections: readonly CordisXCertifiedPermissionProjectionV1[]
}

export interface OfficialPluginProvenanceLookup {
  readonly revision: number
  readonly projection?: CordisXCertifiedPermissionProjectionV1
}

interface PersistedReceiptStoreV1 {
  readonly contract: typeof RECEIPTS_CONTRACT
  readonly revision: number
  readonly plugins: Readonly<Record<string, OfficialOwnerArchiveReceiptV1>>
}

interface PersistedAuthorityStateV1 {
  readonly contract: typeof AUTHORITY_STATE_CONTRACT
  readonly revision: number
  readonly projectionDigest: `sha256:${string}`
  readonly issuedAtByKey: Readonly<Record<string, string>>
}

interface VerifiedStagedSummary {
  readonly id: string
  readonly version: string
  readonly identitySource: string
  readonly artifactIntegrity?: `sha256:${string}`
}

function sha256(value: string): `sha256:${string}` {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function artifactKey(source: string, pluginId: string, version: string, integrity: string): string {
  return [source, pluginId, version, integrity].join('\u0000')
}

function projectionKey(projection: CordisXCertifiedPermissionProjectionV1): string {
  return artifactKey(
    certifiedPermissionProjectionSource(projection),
    projection.pluginId,
    projection.version,
    projection.integrity,
  )
}

function projectionDigest(projections: readonly CordisXCertifiedPermissionProjectionV1[]): `sha256:${string}` {
  return sha256(JSON.stringify(projections.map(item => [projectionKey(item), item.fingerprint, item.revision])))
}

/** Verify that a canonicalSource belongs to a first-party CordisX repository namespace. */
export function isOfficialCordisXCanonicalSource(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2_048) return false
  if (value === OFFICIAL_INTERNAL_SOURCE) return true
  if (!OFFICIAL_GITHUB_SOURCE.test(value) && !OFFICIAL_MONOREPO_PACKAGE_SOURCE.test(value)) return false
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'https:' && parsed.username === '' && parsed.password === ''
      && parsed.port === '' && parsed.search === '' && parsed.hash === '' && parsed.href === value
  } catch {
    return false
  }
}

export function createOfficialProvenancePermissionProjection(input: {
  readonly source: string
  readonly pluginId: string
  readonly version: string
  readonly integrity: `sha256:${string}`
  readonly provenanceKind: OfficialProvenanceKind
  readonly reviewedAt: string
  readonly expiresAt: string
}): CordisXCertifiedPermissionProjectionV1 {
  if (
    !isOfficialCordisXCanonicalSource(input.source) || !PLUGIN_ID.test(input.pluginId)
    || !SEMVER.test(input.version) || !DIGEST.test(input.integrity)
  ) {
    throw new Error('Official plugin provenance projection identity is invalid')
  }
  const payload = {
    source: input.source,
    pluginId: input.pluginId,
    version: input.version,
    integrity: input.integrity,
    reviewPolicy: { id: 'cordisx-official-provenance' as const, version: '1.0.0' },
    reviewedAt: input.reviewedAt,
    expiresAt: input.expiresAt,
    evidence: {
      kind: 'host-verified-official-provenance' as const,
      reference: `https://cordisx.local/provenance/${input.provenanceKind}/${input.pluginId}`,
    },
    feed: {
      generatedAt: input.reviewedAt,
      root: 'https://cordisx.local/official-provenance' as const,
      authority: 'cordisx.host.official-provenance/v1' as const,
    },
  }
  return Object.freeze({
    $schema: CORDISX_CERTIFIED_PERMISSION_PROJECTION_SCHEMA_V1,
    schemaVersion: 1 as const,
    kind: 'cordisx-certified-permission-eligibility' as const,
    status: 'active' as const,
    ...payload,
    fingerprint: sha256(JSON.stringify(payload)),
    revision: input.reviewedAt,
  })
}

async function ensurePrivateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const metadata = await lstat(directory)
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
    throw new Error(`Official plugin provenance directory must be a real directory: ${directory}`)
  }
  if (process.platform !== 'win32') await chmod(directory, 0o700)
}

async function readPrivateJsonFile(filePath: string): Promise<unknown | undefined> {
  let metadata
  try {
    metadata = await lstat(filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  if (metadata.isSymbolicLink() || !metadata.isFile() || metadata.size > MAX_JSON_BYTES) {
    throw new Error(`Official plugin provenance state is invalid: ${filePath}`)
  }
  const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0
  const handle = await open(filePath, constants.O_RDONLY | noFollow)
  try {
    const opened = await handle.stat()
    if (!opened.isFile() || opened.dev !== metadata.dev || opened.ino !== metadata.ino) {
      throw new Error('Official plugin provenance file changed while opening')
    }
    return JSON.parse(await handle.readFile('utf8')) as unknown
  } finally {
    await handle.close()
  }
}

async function writePrivateJsonFile(filePath: string, value: unknown): Promise<void> {
  const directory = path.dirname(filePath)
  await ensurePrivateDirectory(directory)
  const temporary = path.join(directory, `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`)
  const handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600)
  let published = false
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8')
    await handle.sync()
    await handle.close()
    try {
      const target = await lstat(filePath)
      if (target.isSymbolicLink() || !target.isFile()) {
        throw new Error('Refusing to replace non-regular official provenance state file')
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    await rename(temporary, filePath)
    published = true
    if (process.platform !== 'win32') await chmod(filePath, 0o600)
  } finally {
    await handle.close().catch(() => undefined)
    if (!published) await unlink(temporary).catch(() => undefined)
  }
}

function receiptStorePath(homeDir: string, profileId: string): string {
  if (!PROFILE_ID.test(profileId)) throw new Error('Invalid profileId for official plugin provenance')
  return path.join(homeDir, 'state', 'official-plugin-trust', `${profileId}.v1.json`)
}

function authorityStatePath(homeDir: string, profileId: string): string {
  if (!PROFILE_ID.test(profileId)) throw new Error('Invalid profileId for official plugin provenance')
  return path.join(homeDir, 'state', 'official-plugin-trust', `${profileId}.authority.v1.json`)
}

function parseReceiptStore(raw: unknown): PersistedReceiptStoreV1 {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { contract: RECEIPTS_CONTRACT, revision: 0, plugins: {} }
  }
  const record = raw as Record<string, unknown>
  if (
    record.contract !== RECEIPTS_CONTRACT || !Number.isSafeInteger(record.revision) || (record.revision as number) < 0
    || !record.plugins || typeof record.plugins !== 'object' || Array.isArray(record.plugins)
  ) {
    return { contract: RECEIPTS_CONTRACT, revision: 0, plugins: {} }
  }
  const plugins: Record<string, OfficialOwnerArchiveReceiptV1> = Object.create(null)
  for (const [key, entry] of Object.entries(record.plugins as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const item = entry as Record<string, unknown>
    if (
      item.pluginId !== key || !PLUGIN_ID.test(key)
      || !isOfficialCordisXCanonicalSource(item.canonicalSource)
      || typeof item.version !== 'string' || !SEMVER.test(item.version)
      || typeof item.digest !== 'string' || !DIGEST.test(item.digest)
      || typeof item.integrity !== 'string' || !DIGEST.test(item.integrity)
      || item.provenance !== 'owner-cli-archive'
      || typeof item.recordedAt !== 'string' || !Number.isFinite(Date.parse(item.recordedAt))
    ) continue
    plugins[key] = Object.freeze({
      pluginId: key,
      canonicalSource: item.canonicalSource,
      version: item.version,
      digest: item.digest as `sha256:${string}`,
      integrity: item.integrity as `sha256:${string}`,
      provenance: 'owner-cli-archive',
      recordedAt: item.recordedAt,
    })
  }
  return { contract: RECEIPTS_CONTRACT, revision: record.revision as number, plugins }
}

/** Record an owner-verified CLI archive install/update receipt under the profile owner lock. */
export async function recordOfficialOwnerArchiveReceipt(input: {
  readonly homeDir: string
  readonly profileId: string
  readonly pluginId: string
  readonly canonicalSource: string
  readonly version: string
  readonly digest: `sha256:${string}`
  readonly integrity: `sha256:${string}`
  readonly now?: () => number
}): Promise<boolean> {
  if (!isOfficialCordisXCanonicalSource(input.canonicalSource)) return false
  if (!PLUGIN_ID.test(input.pluginId) || !SEMVER.test(input.version)) return false
  if (!DIGEST.test(input.digest) || !DIGEST.test(input.integrity)) return false
  const filePath = receiptStorePath(input.homeDir, input.profileId)
  const existing = parseReceiptStore(await readPrivateJsonFile(filePath).catch(() => undefined))
  const recordedAt = new Date((input.now ?? Date.now)()).toISOString()
  const next: PersistedReceiptStoreV1 = {
    contract: RECEIPTS_CONTRACT,
    revision: existing.revision + 1,
    plugins: {
      ...existing.plugins,
      [input.pluginId]: {
        pluginId: input.pluginId,
        canonicalSource: input.canonicalSource,
        version: input.version,
        digest: input.digest,
        integrity: input.integrity,
        provenance: 'owner-cli-archive',
        recordedAt,
      },
    },
  }
  await writePrivateJsonFile(filePath, next)
  return true
}

export async function readOfficialOwnerArchiveReceipts(
  homeDir: string,
  profileId: string,
): Promise<Readonly<Record<string, OfficialOwnerArchiveReceiptV1>>> {
  const store = parseReceiptStore(
    await readPrivateJsonFile(receiptStorePath(homeDir, profileId)).catch(() => undefined),
  )
  return store.plugins
}

function parseExactLookupIdentity(value: unknown): {
  readonly source: string
  readonly pluginId: string
  readonly version: string
  readonly integrity: `sha256:${string}`
} {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Marketplace Certified artifact identity must be an object')
  }
  const record = value as Record<string, unknown>
  const unknown = Object.keys(record).find(key => !['source', 'pluginId', 'version', 'integrity'].includes(key))
  if (unknown !== undefined) throw new Error(`Marketplace Certified artifact identity.${unknown} is unsupported`)
  if (
    typeof record.source !== 'string' || typeof record.pluginId !== 'string' || !PLUGIN_ID.test(record.pluginId)
    || typeof record.version !== 'string' || !SEMVER.test(record.version)
    || typeof record.integrity !== 'string' || !DIGEST.test(record.integrity)
  ) {
    throw new Error('Marketplace Certified artifact identity is invalid')
  }
  return {
    source: record.source,
    pluginId: record.pluginId,
    version: record.version,
    integrity: record.integrity as `sha256:${string}`,
  }
}

async function readOnlineJournalDigests(homeDir: string, profileId: string): Promise<ReadonlySet<string>> {
  const journalPath = path.join(homeDir, 'state', 'profiles', profileId, 'package-authority', 'journal.v1.json')
  const raw = await readPrivateJsonFile(journalPath).catch(() => undefined)
  const digests = new Set<string>()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return digests
  const transactions = (raw as { readonly transactions?: unknown }).transactions
  if (!transactions || typeof transactions !== 'object' || Array.isArray(transactions)) return digests
  for (const tx of Object.values(transactions as Record<string, unknown>)) {
    if (!tx || typeof tx !== 'object' || Array.isArray(tx)) continue
    const record = tx as {
      readonly operation?: unknown
      readonly affectedPluginIds?: unknown
      readonly after?: { readonly plugins?: unknown }
    }
    if (record.operation !== 'install' && record.operation !== 'update') continue
    const affected = new Set(
      Array.isArray(record.affectedPluginIds)
        ? record.affectedPluginIds.filter((id): id is string => typeof id === 'string')
        : [],
    )
    const plugins = Array.isArray(record.after?.plugins) ? record.after.plugins : []
    for (const plugin of plugins) {
      if (!plugin || typeof plugin !== 'object' || Array.isArray(plugin)) continue
      const item = plugin as { readonly id?: unknown; readonly digest?: unknown }
      if (typeof item.id === 'string' && typeof item.digest === 'string' && affected.has(item.id)) {
        digests.add(`${item.id}\u0000${item.digest}`)
      }
    }
  }
  return digests
}

async function fileStatFingerprint(filePath: string): Promise<string> {
  try {
    const metadata = await lstat(filePath, { bigint: true })
    if (metadata.isSymbolicLink() || !metadata.isFile()) return 'non-regular'
    return `${metadata.dev}:${metadata.ino}:${metadata.mode}:${metadata.size}:${metadata.mtimeNs}:${metadata.ctimeNs}`
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
    return 'error'
  }
}

type BundledChannelArtifact = {
  readonly source: string
  readonly pluginId: 'channel'
  readonly version: string
  readonly integrity: `sha256:${string}`
}

let cachedBundledChannel:
  | { readonly fingerprint: string; readonly value: BundledChannelArtifact | undefined }
  | undefined

async function readBundledChannelArtifact(): Promise<BundledChannelArtifact | undefined> {
  try {
    const root = bundledPluginRoot('channel')
    const parent = path.dirname(root)
    const packagePath = path.join(root, 'package.json')
    const cordisxPackagePath = path.join(root, 'cordisx-package.json')
    const metadataPath = path.join(parent, 'channel-archive.json')
    const archivePath = path.join(parent, 'channel.archive')
    const fingerprint = (await Promise.all([
      fileStatFingerprint(packagePath),
      fileStatFingerprint(cordisxPackagePath),
      fileStatFingerprint(metadataPath),
      fileStatFingerprint(archivePath),
    ])).join('|')
    if (
      cachedBundledChannel !== undefined && cachedBundledChannel.fingerprint === fingerprint
      && !fingerprint.includes('missing') && !fingerprint.includes('error') && !fingerprint.includes('non-regular')
    ) {
      return cachedBundledChannel.value
    }
    const [packageBytes, cordisxPackageBytes, metadataBytes, archiveBytes] = await Promise.all([
      readFile(packagePath, 'utf8'),
      readFile(cordisxPackagePath, 'utf8'),
      readFile(metadataPath, 'utf8'),
      readFile(archivePath),
    ])
    const pkg = JSON.parse(packageBytes) as {
      readonly name?: unknown
      readonly version?: unknown
    }
    const cordisxPkg = JSON.parse(cordisxPackageBytes) as {
      readonly id?: unknown
      readonly version?: unknown
      readonly canonicalSource?: unknown
    }
    const meta = JSON.parse(metadataBytes) as { readonly source?: unknown; readonly integrity?: unknown }
    const integrity = `sha256:${createHash('sha256').update(archiveBytes).digest('hex')}` as const
    const validMetaSource = typeof meta.source === 'string'
      && /^github:cordisx\/plugin-channel#[a-f0-9]{40}$/u.test(meta.source)
    const value = (
        pkg.name !== '@cordisx/channel' || typeof pkg.version !== 'string' || !SEMVER.test(pkg.version)
        || cordisxPkg.id !== 'channel' || cordisxPkg.version !== pkg.version
        || !isOfficialCordisXCanonicalSource(cordisxPkg.canonicalSource)
        || !validMetaSource || meta.integrity !== integrity
      )
      ? undefined
      : Object.freeze({
        source: cordisxPkg.canonicalSource,
        pluginId: 'channel' as const,
        version: pkg.version,
        integrity,
      })
    cachedBundledChannel = { fingerprint, value }
    return value
  } catch {
    return undefined
  }
}

function extractTrustedFeedFacts(
  feeds: readonly Readonly<{ root: string; generatedAt: string; feedText: string }>[],
): {
  readonly revokedVersions: ReadonlySet<string>
  readonly revokedArtifacts: ReadonlySet<string>
  readonly officialIdentities: ReadonlySet<string>
  readonly officialArtifacts: readonly Readonly<{
    source: string
    pluginId: string
    version: string
    integrity: `sha256:${string}`
    generatedAt: string
  }>[]
} {
  const revokedVersions = new Set<string>()
  const revokedArtifacts = new Set<string>()
  const officialIdentities = new Set<string>()
  const officialArtifacts: Array<{
    source: string
    pluginId: string
    version: string
    integrity: `sha256:${string}`
    generatedAt: string
  }> = []
  for (const entry of feeds) {
    let parsed: Record<string, unknown>
    try {
      const value = JSON.parse(entry.feedText) as unknown
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue
      parsed = value as Record<string, unknown>
    } catch {
      continue
    }
    const trust = parsed.trust && typeof parsed.trust === 'object' && !Array.isArray(parsed.trust)
      ? parsed.trust as Record<string, unknown>
      : undefined
    const authority = trust?.authority
    const officialFeed = authority === 'cordisx.marketplace.codeowners/v1'
      || authority === 'byted.cordisx-marketplace.codeowners/v1'
    const certifications = Array.isArray(parsed.certifications) ? parsed.certifications : []
    for (const rawCert of certifications) {
      if (!rawCert || typeof rawCert !== 'object' || Array.isArray(rawCert)) continue
      const cert = rawCert as Record<string, unknown>
      const identity = cert.identity && typeof cert.identity === 'object' && !Array.isArray(cert.identity)
        ? cert.identity as Record<string, unknown>
        : undefined
      const source = typeof identity?.canonicalSource === 'string' ? identity.canonicalSource : undefined
      const pluginId = typeof identity?.pluginId === 'string' ? identity.pluginId : undefined
      const version = typeof identity?.version === 'string' ? identity.version : undefined
      const integrity = typeof identity?.integrity === 'string' ? identity.integrity : undefined
      if (cert.status === 'revoked' && source && pluginId && version) {
        revokedVersions.add(`${source}\u0000${pluginId}\u0000${version}`)
        if (integrity) revokedArtifacts.add(artifactKey(source, pluginId, version, integrity))
      }
    }
    if (!officialFeed) continue
    const officialRecords = Array.isArray(parsed.official) ? parsed.official : []
    for (const rawOfficial of officialRecords) {
      if (!rawOfficial || typeof rawOfficial !== 'object' || Array.isArray(rawOfficial)) continue
      const record = rawOfficial as Record<string, unknown>
      if (record.status !== 'active') continue
      const identity = record.identity && typeof record.identity === 'object' && !Array.isArray(record.identity)
        ? record.identity as Record<string, unknown>
        : undefined
      if (isOfficialCordisXCanonicalSource(identity?.canonicalSource) && typeof identity?.pluginId === 'string') {
        officialIdentities.add(`${identity.canonicalSource}\u0000${identity.pluginId}`)
      }
    }
    const plugins = Array.isArray(parsed.plugins) ? parsed.plugins : []
    for (const rawPlugin of plugins) {
      if (!rawPlugin || typeof rawPlugin !== 'object' || Array.isArray(rawPlugin)) continue
      const plugin = rawPlugin as Record<string, unknown>
      const source = plugin.source
      const pluginId = plugin.id
      const version = plugin.version
      const artifact = plugin.artifact && typeof plugin.artifact === 'object' && !Array.isArray(plugin.artifact)
        ? plugin.artifact as Record<string, unknown>
        : undefined
      const packageName = typeof artifact?.packageName === 'string' ? artifact.packageName : ''
      const integrity = typeof artifact?.integrity === 'string' ? artifact.integrity : ''
      if (
        !isOfficialCordisXCanonicalSource(source) || typeof pluginId !== 'string' || !PLUGIN_ID.test(pluginId)
        || typeof version !== 'string' || !SEMVER.test(version) || !DIGEST.test(integrity)
      ) continue
      const firstPartyPackage = packageName.startsWith('@cordisx/')
        || packageName.startsWith('@byted/cordisx-plugin-')
        || officialIdentities.has(`${source}\u0000${pluginId}`)
      if (!firstPartyPackage) continue
      officialIdentities.add(`${source}\u0000${pluginId}`)
      officialArtifacts.push({
        source,
        pluginId,
        version,
        integrity: integrity as `sha256:${string}`,
        generatedAt: entry.generatedAt,
      })
    }
  }
  return { revokedVersions, revokedArtifacts, officialIdentities, officialArtifacts }
}

/**
 * Host-private provenance authority combining Marketplace Certified projections
 * with provenance-verified first-party official plugins and owner-CLI installs.
 */
export class OfficialPluginProvenanceAuthority implements CertifiedPermissionSnapshotSource {
  private readonly now: () => number
  private readonly listeners = new Set<(revision: number) => void>()
  private readonly stagedCache = new Map<string, VerifiedStagedSummary>()
  private readonly receiptPath: string
  private readonly statePath: string
  private readonly activePath: string
  private readonly journalPath: string
  private readonly unsubscribeMarketplace: () => void
  private state: PersistedAuthorityStateV1
  private projections: readonly CordisXCertifiedPermissionProjectionV1[] = Object.freeze([])
  private lastWatermark: string | undefined
  private lastHadPublisherGrantIssuers = false
  private operationTail: Promise<void> = Promise.resolve()
  private disposed = false
  private readonly watchPaths: readonly string[]
  private readonly watchListener = (_current: Stats, _previous: Stats): void => {
    void this.refreshLocal().catch(() => undefined)
  }

  private constructor(
    private readonly options: LauncherMarketplaceCertifiedAuthorityOptions,
    private readonly marketplace: LauncherMarketplaceCertifiedAuthority,
    initialState: PersistedAuthorityStateV1,
  ) {
    this.now = options.now ?? Date.now
    this.state = initialState
    this.receiptPath = receiptStorePath(options.homeDir, options.profileId)
    this.statePath = authorityStatePath(options.homeDir, options.profileId)
    this.activePath = path.join(options.homeDir, 'state', 'profiles', options.profileId, 'plugins', 'active.json')
    this.journalPath = path.join(
      options.homeDir,
      'state',
      'profiles',
      options.profileId,
      'package-authority',
      'journal.v1.json',
    )
    this.watchPaths = [this.receiptPath, this.activePath]
    this.unsubscribeMarketplace = marketplace.subscribe(() => {
      void this.refreshLocal().catch(() => undefined)
    })
  }

  static async open(
    options: LauncherMarketplaceCertifiedAuthorityOptions,
  ): Promise<OfficialPluginProvenanceAuthority> {
    const marketplace = await LauncherMarketplaceCertifiedAuthority.open(options)
    try {
      const stateFile = authorityStatePath(options.homeDir, options.profileId)
      await ensurePrivateDirectory(path.dirname(stateFile))
      const existing = await readPrivateJsonFile(stateFile).catch(() => undefined)
      const initialState = OfficialPluginProvenanceAuthority.parseState(existing)
      const authority = new OfficialPluginProvenanceAuthority(options, marketplace, initialState)
      await authority.refreshLocal()
      if (options.watchConfig !== false) {
        for (const target of authority.watchPaths) {
          watchFile(target, { persistent: false, interval: WATCH_INTERVAL_MS }, authority.watchListener)
        }
      }
      return authority
    } catch (error) {
      await marketplace.dispose()
      throw error
    }
  }

  private static parseState(raw: unknown): PersistedAuthorityStateV1 {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return {
        contract: AUTHORITY_STATE_CONTRACT,
        revision: 0,
        projectionDigest: projectionDigest([]),
        issuedAtByKey: {},
      }
    }
    const record = raw as Record<string, unknown>
    if (
      record.contract !== AUTHORITY_STATE_CONTRACT
      || !Number.isSafeInteger(record.revision) || (record.revision as number) < 0
      || typeof record.projectionDigest !== 'string' || !DIGEST.test(record.projectionDigest)
      || !record.issuedAtByKey || typeof record.issuedAtByKey !== 'object' || Array.isArray(record.issuedAtByKey)
    ) {
      return {
        contract: AUTHORITY_STATE_CONTRACT,
        revision: 0,
        projectionDigest: projectionDigest([]),
        issuedAtByKey: {},
      }
    }
    const issuedAtByKey: Record<string, string> = Object.create(null)
    for (const [key, value] of Object.entries(record.issuedAtByKey as Record<string, unknown>)) {
      if (typeof value === 'string' && Number.isFinite(Date.parse(value))) issuedAtByKey[key] = value
    }
    return {
      contract: AUTHORITY_STATE_CONTRACT,
      revision: record.revision as number,
      projectionDigest: record.projectionDigest as `sha256:${string}`,
      issuedAtByKey,
    }
  }

  snapshot(): OfficialPluginProvenanceSnapshot {
    const now = this.now()
    return Object.freeze({
      revision: this.state.revision,
      projections: Object.freeze(this.projections.filter(item => Date.parse(item.expiresAt) > now)),
    })
  }

  subscribe(listener: (revision: number) => void): () => void {
    if (this.disposed) throw new Error('Official plugin provenance authority is disposed')
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Re-fetch remote marketplace feeds and recompute local official provenance. */
  async refresh(): Promise<OfficialPluginProvenanceSnapshot> {
    if (this.disposed) throw new Error('Official plugin provenance authority is disposed')
    await this.marketplace.refresh()
    return await this.refreshLocal()
  }

  /** Recompute local receipts/activation against cached verified marketplace feeds without remote HTTP blocking. */
  refreshLocal(): Promise<OfficialPluginProvenanceSnapshot> {
    if (this.disposed) return Promise.reject(new Error('Official plugin provenance authority is disposed'))
    const next = this.operationTail.catch(() => undefined).then(async () => await this.recompute())
    this.operationTail = next.then(() => undefined, () => undefined)
    return next
  }

  /** Full lookup refreshing both remote feeds and local owner provenance. */
  async lookup(value: unknown): Promise<OfficialPluginProvenanceLookup> {
    const identity = parseExactLookupIdentity(value)
    const snapshot = await this.refresh()
    const key = artifactKey(identity.source, identity.pluginId, identity.version, identity.integrity)
    const projection = snapshot.projections.find(item => projectionKey(item) === key)
    return { revision: snapshot.revision, ...(projection === undefined ? {} : { projection }) }
  }

  /** Fast non-blocking lookup refreshing local receipts/activation without waiting on remote HTTPS feeds. */
  async lookupCurrent(value: unknown): Promise<OfficialPluginProvenanceLookup> {
    const identity = parseExactLookupIdentity(value)
    const snapshot = await this.refreshLocal()
    const key = artifactKey(identity.source, identity.pluginId, identity.version, identity.integrity)
    const projection = snapshot.projections.find(item => projectionKey(item) === key)
    return { revision: snapshot.revision, ...(projection === undefined ? {} : { projection }) }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribeMarketplace()
    for (const target of this.watchPaths) unwatchFile(target, this.watchListener)
    this.listeners.clear()
    await Promise.allSettled([this.operationTail, this.marketplace.dispose()])
  }

  private async loadVerifiedStaged(digest: `sha256:${string}`): Promise<VerifiedStagedSummary | undefined> {
    const cached = this.stagedCache.get(digest)
    if (cached !== undefined) return cached
    try {
      const staged = await loadStagedPluginPackage(this.options.homeDir, digest)
      const summary: VerifiedStagedSummary = Object.freeze({
        id: staged.manifest.id,
        version: staged.manifest.version,
        identitySource: staged.identitySource,
        ...(staged.artifactIntegrity === undefined ? {} : { artifactIntegrity: staged.artifactIntegrity }),
      })
      this.stagedCache.set(digest, summary)
      return summary
    } catch {
      return undefined
    }
  }

  private async recompute(): Promise<OfficialPluginProvenanceSnapshot> {
    const nowMs = this.now()
    const nowDate = new Date(nowMs)
    const baseSnapshot = this.marketplace.snapshot()
    const enabledFeeds = this.marketplace.enabledFeedTexts()
    const [receiptStat, activeStat, configStat, journalStat] = await Promise.all([
      fileStatFingerprint(this.receiptPath),
      fileStatFingerprint(this.activePath),
      fileStatFingerprint(this.options.configPath),
      fileStatFingerprint(this.journalPath),
    ])
    const watermark = [
      String(baseSnapshot.revision),
      String(Math.floor(nowMs / 60_000)),
      enabledFeeds.map(feed => `${feed.root}:${feed.generatedAt}:${feed.feedText.length}`).join(','),
      receiptStat,
      activeStat,
      configStat,
      journalStat,
    ].join('\u0000')
    if (this.lastWatermark === watermark && !this.lastHadPublisherGrantIssuers) {
      return this.snapshot()
    }
    const byKey = new Map<string, CordisXCertifiedPermissionProjectionV1>()
    for (const rawProjection of baseSnapshot.projections) {
      const projection = rawProjection as unknown as CordisXCertifiedPermissionProjectionV1
      byKey.set(projectionKey(projection), projection)
    }

    const feedFacts = extractTrustedFeedFacts(enabledFeeds)
    const isRevoked = (source: string, pluginId: string, version: string, integrity: string): boolean =>
      feedFacts.revokedArtifacts.has(artifactKey(source, pluginId, version, integrity))
      || feedFacts.revokedVersions.has(`${source}\u0000${pluginId}\u0000${version}`)

    const nextIssuedAt: Record<string, string> = Object.create(null)
    const admit = (
      source: string,
      pluginId: string,
      version: string,
      integrity: `sha256:${string}`,
      provenanceKind: OfficialProvenanceKind,
      preferredReviewedAt?: string,
      explicitExpiresAt?: string,
    ): void => {
      if (!isOfficialCordisXCanonicalSource(source) || isRevoked(source, pluginId, version, integrity)) return
      const key = artifactKey(source, pluginId, version, integrity)
      if (byKey.has(key)) return
      const priorIssued = this.state.issuedAtByKey[key]
      const priorValid = priorIssued !== undefined && Date.parse(priorIssued) <= nowMs
        && Date.parse(priorIssued) + ONE_YEAR_MS > nowMs
      const candidateReviewed = priorValid
        ? priorIssued!
        : preferredReviewedAt !== undefined && Date.parse(preferredReviewedAt) <= nowMs
            && Date.parse(preferredReviewedAt) + ONE_YEAR_MS > nowMs
        ? preferredReviewedAt
        : nowDate.toISOString()
      const expiresAt = explicitExpiresAt ?? new Date(Date.parse(candidateReviewed) + ONE_YEAR_MS).toISOString()
      if (Date.parse(expiresAt) <= nowMs) return
      const projection = createOfficialProvenancePermissionProjection({
        source,
        pluginId,
        version,
        integrity,
        provenanceKind,
        reviewedAt: candidateReviewed,
        expiresAt,
      })
      const normalized = normalizeCertifiedPermissionProjectionV1(
        projection,
        { source, pluginId },
        { version, integrity },
        nowDate,
      )
      if (normalized === undefined) return
      nextIssuedAt[key] = candidateReviewed
      byKey.set(key, normalized)
    }

    // 1. Trusted official marketplace first-party plugins (even when awaiting separate certification entry).
    for (const item of feedFacts.officialArtifacts) {
      admit(item.source, item.pluginId, item.version, item.integrity, 'trusted-marketplace', item.generatedAt)
    }

    // 2. Owner-verified CLI archive install receipts.
    const receipts = await readOfficialOwnerArchiveReceipts(this.options.homeDir, this.options.profileId)
    for (const receipt of Object.values(receipts)) {
      const staged = await this.loadVerifiedStaged(receipt.digest)
      if (
        staged && staged.id === receipt.pluginId && staged.version === receipt.version
        && staged.identitySource === receipt.canonicalSource && staged.artifactIntegrity === receipt.integrity
      ) {
        admit(
          receipt.canonicalSource,
          receipt.pluginId,
          receipt.version,
          receipt.integrity,
          'owner-cli-archive',
          receipt.recordedAt,
        )
      }
    }

    // 3. Active profile packages: owner-receipt continuity across digest upgrades + offline owner-CLI installs.
    const homeConfig = await loadHomeConfig(this.options.configPath).catch(() => undefined)
    const configuredSources = homeConfig === undefined
      ? []
      : resolveHomeConfigMarketplaceSources(homeConfig, this.options.profileId)
    const hasEnabledUntrustedMarketplace = configuredSources.some(source => source.enabled && !source.trusted)
    const store = new PluginActivationStore(this.options.homeDir, this.options.profileId, 'provenance-read')
    const [active, onlineDigests] = await Promise.all([
      store.loadActive().catch(() => undefined),
      readOnlineJournalDigests(this.options.homeDir, this.options.profileId),
    ])
    for (const item of active?.plugins ?? []) {
      const staged = await this.loadVerifiedStaged(item.digest)
      if (
        !staged || !staged.artifactIntegrity || staged.id !== item.id || staged.version !== item.version
        || !isOfficialCordisXCanonicalSource(staged.identitySource)
      ) continue
      const receipt = receipts[item.id]
      const committedOfflineByOwner = !onlineDigests.has(`${item.id}\u0000${item.digest}`)
      const matchesReceipt = receipt !== undefined && receipt.canonicalSource === staged.identitySource
        && (receipt.digest === item.digest || committedOfflineByOwner)
      const expectedGithubRepo = `https://github.com/cordisx/plugin-${item.id}`
      const knownOfficialIdentity = feedFacts.officialIdentities.has(`${staged.identitySource}\u0000${item.id}`)
        || (!hasEnabledUntrustedMarketplace
          && (staged.identitySource === OFFICIAL_INTERNAL_SOURCE || staged.identitySource === expectedGithubRepo
            || staged.identitySource === `https://github.com/cordisx/${item.id}`))
      if (matchesReceipt || (committedOfflineByOwner && knownOfficialIdentity)) {
        admit(
          staged.identitySource,
          staged.id,
          staged.version,
          staged.artifactIntegrity,
          'owner-cli-archive',
          receipt?.recordedAt,
        )
      }
    }

    // 4. Bundled official Channel archive (cordisx:channel) & verified active PublisherGrants.
    if (
      homeConfig?.plugins.some(plugin =>
        plugin.id === 'channel' && plugin.enabled !== false && plugin.entry === 'cordisx:channel'
      )
    ) {
      const bundled = await readBundledChannelArtifact()
      if (bundled) {
        admit(bundled.source, bundled.pluginId, bundled.version, bundled.integrity, 'bundled-official')
      }
    }
    this.lastHadPublisherGrantIssuers = Boolean(homeConfig && homeConfig.publisherGrantIssuers.length > 0)
    if (homeConfig && homeConfig.publisherGrantIssuers.length > 0 && active) {
      const grantStore = await DirectPublisherGrantStore.open(this.options.homeDir).catch(() => undefined)
      const records = await grantStore?.records().catch(() => []) ?? []
      if (grantStore && records.length > 0) {
        const grantAuthority = new DirectPublisherGrantAuthority(
          new StaticPublisherKeyRegistry(homeConfig.publisherGrantIssuers),
          new MacOSMachineIdentityProvider(),
          grantStore,
        )
        for (const item of active.plugins) {
          const staged = await this.loadVerifiedStaged(item.digest)
          if (!staged?.artifactIntegrity || !isOfficialCordisXCanonicalSource(staged.identitySource)) continue
          const status = await grantAuthority.status({ pluginId: staged.id, version: staged.version }, nowDate)
            .catch(() => undefined)
          if (
            status && (status.status === 'authorized' || status.status === 'refresh-due' || status.status === 'grace')
            && status.expiresAt !== undefined
          ) {
            admit(
              staged.identitySource,
              staged.id,
              staged.version,
              staged.artifactIntegrity,
              'publisher-grant',
              undefined,
              status.expiresAt,
            )
          }
        }
      }
    }

    const projections = Object.freeze(
      [...byKey.values()].sort((left, right) => compareCodeUnits(projectionKey(left), projectionKey(right))),
    )
    const digest = projectionDigest(projections)
    const minRevision = Math.max(this.state.revision, baseSnapshot.revision)
    if (
      digest === this.state.projectionDigest && this.state.revision >= minRevision
      && JSON.stringify(nextIssuedAt) === JSON.stringify(this.state.issuedAtByKey)
    ) {
      this.projections = projections
      this.lastWatermark = watermark
      return this.snapshot()
    }
    const nextRevision = digest === this.state.projectionDigest && this.state.revision === 0 && minRevision > 0
      ? minRevision
      : digest !== this.state.projectionDigest || minRevision > this.state.revision
      ? Math.max(this.state.revision + 1, minRevision)
      : this.state.revision
    const nextState: PersistedAuthorityStateV1 = {
      contract: AUTHORITY_STATE_CONTRACT,
      revision: nextRevision,
      projectionDigest: digest,
      issuedAtByKey: nextIssuedAt,
    }
    await writePrivateJsonFile(this.statePath, nextState)
    const revisionAdvanced = nextState.revision !== this.state.revision
    this.state = nextState
    this.projections = projections
    this.lastWatermark = watermark
    if (revisionAdvanced) {
      for (const listener of [...this.listeners]) {
        try {
          listener(this.state.revision)
        } catch { /* isolate consumer errors */ }
      }
    }
    return this.snapshot()
  }
}
