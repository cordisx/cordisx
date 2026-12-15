import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { loadHomeConfig } from '../config/home-config.js'
import { enabledHomeEnvironment } from '../config/home-config-environment.js'
import type { FetchLike } from './http-client.js'
import {
  isValidMeshNodeId,
  isValidMeshZoneId,
  MESH_DEFAULT_ZONE_ID,
  type MeshModelProtocol,
  type MeshNodeDescriptor,
  type MeshPeerLinkPolicy,
  type MeshZoneId,
} from './protocol-v1.js'

export const MESH_MODEL_PROXY_SCOPE = 'model-proxy' as const

export interface MeshModelProxyExportPolicy {
  readonly serviceId: string
  readonly displayName: string
  /** Stays strictly local on the owning node; NEVER serialized to peers. */
  readonly baseUrl: string
  /** Environment variable name resolved strictly on the owning node; NEVER serialized to peers. */
  readonly apiKeyEnv?: string
  readonly protocols: readonly MeshModelProtocol[]
  readonly models?: readonly string[]
  readonly allowedZones: readonly MeshZoneId[]
  readonly allowedNodeIds?: readonly string[]
  readonly allowedGroups?: readonly string[]
  readonly enabled: boolean
  readonly timeoutMs?: number
}

/**
 * Safe public projection exposed to authorized peers and Web Manager UI.
 * Contains ZERO upstream URLs, API keys, OAuth tokens, cookies, or env var names.
 */
export interface MeshSharedModelServiceDescriptor {
  readonly serviceId: string
  readonly displayName: string
  readonly originNodeId: string
  readonly originDisplayName: string
  readonly zoneId: MeshZoneId
  readonly protocols: readonly MeshModelProtocol[]
  readonly models: readonly string[]
  readonly credentialTier: 'zero-secret-proxy'
  readonly proxyPath: string
  readonly enabled: boolean
}

export interface MeshModelProxyCatalogResponse {
  readonly ok: true
  readonly nodeId: string
  readonly displayName: string
  readonly zoneId: MeshZoneId
  readonly services: readonly MeshSharedModelServiceDescriptor[]
}

export interface MeshModelProxyAuthorizationResult {
  readonly ok: true
  readonly policy: MeshModelProxyExportPolicy
}

export interface MeshModelProxyAuthorizationDenied {
  readonly ok: false
  readonly status: 403 | 404
  readonly code: 'FORBIDDEN' | 'NOT_FOUND'
  readonly reason: string
}

export interface MeshModelProxyUpstreamAuth {
  readonly headers: Readonly<Record<string, string>>
  readonly secretValues?: readonly string[]
}

export type MeshModelProxyUpstreamAuthResolver = (
  serviceId: string,
  policy: MeshModelProxyExportPolicy,
) => Promise<MeshModelProxyUpstreamAuth | undefined> | MeshModelProxyUpstreamAuth | undefined

interface StoredModelProxyDocument {
  readonly version: 1
  readonly exports: Readonly<Record<string, MeshModelProxyExportPolicy>>
}

const SERVICE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,95}$/u
const SUPPORTED_PROTOCOLS = new Set<MeshModelProtocol>([
  'anthropic-messages',
  'openai-responses',
  'openai-completions',
  'google-generative-ai',
])
const ALLOWED_PROXY_PATH_RE =
  /^\/(?:v1\/(?:models(?:\/[A-Za-z0-9._:-]+)?|chat\/completions|responses|messages|embeddings)|models(?:\/[A-Za-z0-9._:-]+)?|chat\/completions|responses|messages|v1beta\/models\/[A-Za-z0-9._:-]+:[A-Za-z]+)$/u
const STRIPPED_REQUEST_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'x-goog-api-key',
  'cookie',
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'x-cordisx-mesh-node',
  'x-cordisx-mesh-hlc',
  'x-cordisx-mesh-nonce',
  'x-cordisx-mesh-sig',
  'x-cordisx-mesh-principal',
])
const STRIPPED_RESPONSE_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'x-goog-api-key',
  'cookie',
  'set-cookie',
  'www-authenticate',
  'proxy-authenticate',
  'connection',
  'transfer-encoding',
  'keep-alive',
])

async function writeAtomic0600(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o700).catch(() => undefined)
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
  try {
    await writeFile(tmpPath, content, { mode: 0o600 })
    await chmod(tmpPath, 0o600)
    await rename(tmpPath, filePath)
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined)
    throw error
  }
}

export function isValidModelProxyServiceId(value: unknown): value is string {
  return typeof value === 'string' && SERVICE_ID_RE.test(value)
}

export function isAllowedModelProxySubpath(subpath: string): boolean {
  if (!subpath.startsWith('/') || subpath.includes('..') || subpath.includes('\\') || subpath.includes('\0')) {
    return false
  }
  const pathOnly = subpath.split('?', 1)[0] ?? subpath
  return ALLOWED_PROXY_PATH_RE.test(pathOnly)
}

export function scrubSecretsFromText(text: string, secretValues: readonly string[]): string {
  let sanitized = text
  for (const secret of secretValues) {
    if (secret && secret.length >= 4) {
      sanitized = sanitized.split(secret).join('[REDACTED]')
    }
  }
  return sanitized
}

function validateBaseUrl(rawUrl: string): string {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`Invalid model proxy upstream baseUrl "${rawUrl}"`)
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Model proxy upstream baseUrl must use http:// or https://')
  }
  if (parsed.username || parsed.password) {
    throw new Error('Model proxy upstream baseUrl must not embed credentials')
  }
  return parsed.toString().replace(/\/+$/u, '')
}

export function sanitizeModelProxyPolicy(input: MeshModelProxyExportPolicy): MeshModelProxyExportPolicy {
  if (!isValidModelProxyServiceId(input.serviceId)) {
    throw new Error(`Invalid model proxy serviceId "${String(input.serviceId)}"`)
  }
  const displayName = (input.displayName || input.serviceId).trim()
  if (!displayName) throw new Error('Model proxy displayName is required')
  const baseUrl = validateBaseUrl(input.baseUrl)
  if (!Array.isArray(input.protocols) || input.protocols.length === 0) {
    throw new Error('Model proxy export requires at least one protocol')
  }
  const protocols = [...new Set(input.protocols.filter(p => SUPPORTED_PROTOCOLS.has(p)))]
  if (protocols.length === 0) {
    throw new Error('Model proxy export contains no supported protocols')
  }
  if (!Array.isArray(input.allowedZones) || input.allowedZones.length === 0) {
    throw new Error('Model proxy export requires at least one allowedZones entry')
  }
  for (const z of input.allowedZones) {
    if (!isValidMeshZoneId(z)) throw new Error(`Invalid allowedZones entry "${String(z)}"`)
  }
  if (input.allowedNodeIds !== undefined) {
    for (const nodeId of input.allowedNodeIds) {
      if (!isValidMeshNodeId(nodeId)) throw new Error(`Invalid allowedNodeIds entry "${String(nodeId)}"`)
    }
  }
  return {
    serviceId: input.serviceId,
    displayName,
    baseUrl,
    ...(input.apiKeyEnv?.trim() ? { apiKeyEnv: input.apiKeyEnv.trim() } : {}),
    protocols,
    ...(input.models ? { models: [...new Set(input.models.map(m => m.trim()).filter(Boolean))] } : {}),
    allowedZones: [...new Set(input.allowedZones)],
    ...(input.allowedNodeIds ? { allowedNodeIds: [...new Set(input.allowedNodeIds)] } : {}),
    ...(input.allowedGroups ? { allowedGroups: [...new Set(input.allowedGroups)] } : {}),
    enabled: Boolean(input.enabled),
    ...(typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
      ? { timeoutMs: Math.trunc(input.timeoutMs) }
      : {}),
  }
}

/**
 * Fail-closed check verifying that `senderNodeId` in `zoneId` is permitted to access
 * an exported model service through the owning node's zero-secret proxy.
 */
export function authorizePeerModelProxyAccess(input: {
  readonly policy: MeshModelProxyExportPolicy | undefined
  readonly senderNodeId: string
  readonly senderGroups?: readonly string[]
  readonly zoneId: MeshZoneId
  readonly linkPolicy?: MeshPeerLinkPolicy | undefined
}): MeshModelProxyAuthorizationResult | MeshModelProxyAuthorizationDenied {
  const { policy, senderNodeId, senderGroups, zoneId, linkPolicy } = input
  if (!policy || !policy.enabled) {
    return { ok: false, status: 404, code: 'NOT_FOUND', reason: 'model-proxy-service-not-exported' }
  }
  if (!policy.allowedZones.includes(zoneId)) {
    return { ok: false, status: 403, code: 'FORBIDDEN', reason: 'model-proxy-zone-denied' }
  }
  if (linkPolicy) {
    if (linkPolicy.zoneId !== zoneId) {
      return { ok: false, status: 403, code: 'FORBIDDEN', reason: 'model-proxy-cross-zone-denied' }
    }
    if (!linkPolicy.exportScopes.includes(MESH_MODEL_PROXY_SCOPE)) {
      return { ok: false, status: 403, code: 'FORBIDDEN', reason: 'model-proxy-export-scope-denied' }
    }
    if (linkPolicy.exportCategories !== undefined && !linkPolicy.exportCategories.includes('models')) {
      return { ok: false, status: 403, code: 'FORBIDDEN', reason: 'model-proxy-category-denied' }
    }
  }
  if (policy.allowedNodeIds && policy.allowedNodeIds.length > 0 && !policy.allowedNodeIds.includes(senderNodeId)) {
    return { ok: false, status: 403, code: 'FORBIDDEN', reason: 'model-proxy-node-denied' }
  }
  if (policy.allowedGroups && policy.allowedGroups.length > 0) {
    const groups = senderGroups ?? []
    if (!policy.allowedGroups.some(g => groups.includes(g))) {
      return { ok: false, status: 403, code: 'FORBIDDEN', reason: 'model-proxy-group-denied' }
    }
  }
  return { ok: true, policy }
}

/** Convert an internal export policy into a strictly secret-free peer/UI descriptor. */
export function toSharedModelServiceDescriptor(input: {
  readonly policy: MeshModelProxyExportPolicy
  readonly originNodeId: string
  readonly originDisplayName: string
  readonly zoneId: MeshZoneId
}): MeshSharedModelServiceDescriptor {
  return {
    serviceId: input.policy.serviceId,
    displayName: input.policy.displayName,
    originNodeId: input.originNodeId,
    originDisplayName: input.originDisplayName,
    zoneId: input.zoneId,
    protocols: [...input.policy.protocols],
    models: [...(input.policy.models ?? [])],
    credentialTier: 'zero-secret-proxy',
    proxyPath: `/api/mesh/model-proxy/${encodeURIComponent(input.policy.serviceId)}`,
    enabled: input.policy.enabled,
  }
}

/**
 * Persistent 0600 store for owning-node model-proxy opt-in exports (`<CORDISX_HOME>/mesh/model-proxy.json`)
 * and zero-secret upstream request forwarding.
 */
export class MeshModelProxyService {
  readonly filePath: string
  private writeQueue: Promise<void> = Promise.resolve()
  private loaded = false
  private readonly exportsMap = new Map<string, MeshModelProxyExportPolicy>()
  private readonly fetchImpl: FetchLike
  private readonly resolveUpstreamAuth?: MeshModelProxyUpstreamAuthResolver

  constructor(
    readonly homeDir: string,
    options: {
      readonly fetch?: FetchLike
      readonly resolveUpstreamAuth?: MeshModelProxyUpstreamAuthResolver
    } = {},
  ) {
    this.filePath = path.join(homeDir, 'mesh', 'model-proxy.json')
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis)
    if (options.resolveUpstreamAuth) this.resolveUpstreamAuth = options.resolveUpstreamAuth
  }

  private serialized<T>(op: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(op, op)
    this.writeQueue = next.then(() => undefined, () => undefined)
    return next
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<StoredModelProxyDocument>
      if (parsed && parsed.version === 1 && parsed.exports && typeof parsed.exports === 'object') {
        for (const [serviceId, entry] of Object.entries(parsed.exports)) {
          try {
            const cleaned = sanitizeModelProxyPolicy({ ...entry, serviceId })
            this.exportsMap.set(cleaned.serviceId, cleaned)
          } catch {
            // Skip malformed entries fail-closed.
          }
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
    }
    this.loaded = true
  }

  private async persist(): Promise<void> {
    const doc: StoredModelProxyDocument = {
      version: 1,
      exports: Object.fromEntries(this.exportsMap.entries()),
    }
    await writeAtomic0600(this.filePath, `${JSON.stringify(doc, null, 2)}\n`)
  }

  async upsertExport(policy: MeshModelProxyExportPolicy): Promise<MeshModelProxyExportPolicy> {
    const cleaned = sanitizeModelProxyPolicy(policy)
    return await this.serialized(async () => {
      await this.ensureLoaded()
      this.exportsMap.set(cleaned.serviceId, cleaned)
      await this.persist()
      return cleaned
    })
  }

  async removeExport(serviceId: string): Promise<boolean> {
    return await this.serialized(async () => {
      await this.ensureLoaded()
      const deleted = this.exportsMap.delete(serviceId)
      if (deleted) await this.persist()
      return deleted
    })
  }

  async getExport(serviceId: string): Promise<MeshModelProxyExportPolicy | undefined> {
    await this.ensureLoaded()
    return this.exportsMap.get(serviceId)
  }

  async listLocalExports(): Promise<readonly MeshModelProxyExportPolicy[]> {
    await this.ensureLoaded()
    return [...this.exportsMap.values()].sort((a, b) => a.serviceId.localeCompare(b.serviceId))
  }

  async listAuthorizedServicesForPeer(input: {
    readonly originNodeId: string
    readonly originDisplayName: string
    readonly senderNodeId: string
    readonly senderGroups?: readonly string[]
    readonly zoneId?: MeshZoneId
    readonly linkPolicy?: MeshPeerLinkPolicy | undefined
  }): Promise<readonly MeshSharedModelServiceDescriptor[]> {
    await this.ensureLoaded()
    const effectiveZone = input.zoneId ?? input.linkPolicy?.zoneId ?? MESH_DEFAULT_ZONE_ID
    const out: MeshSharedModelServiceDescriptor[] = []
    for (const policy of this.exportsMap.values()) {
      const check = authorizePeerModelProxyAccess({
        policy,
        senderNodeId: input.senderNodeId,
        ...(input.senderGroups ? { senderGroups: input.senderGroups } : {}),
        zoneId: effectiveZone,
        linkPolicy: input.linkPolicy,
      })
      if (check.ok) {
        out.push(
          toSharedModelServiceDescriptor({
            policy,
            originNodeId: input.originNodeId,
            originDisplayName: input.originDisplayName,
            zoneId: effectiveZone,
          }),
        )
      }
    }
    return out.sort((a, b) => a.serviceId.localeCompare(b.serviceId))
  }

  private async resolveLocalUpstreamCredentials(
    policy: MeshModelProxyExportPolicy,
  ): Promise<{ readonly headers: Record<string, string>; readonly secretValues: readonly string[] }> {
    const headers: Record<string, string> = {}
    const secretValues: string[] = []

    if (this.resolveUpstreamAuth) {
      const custom = await this.resolveUpstreamAuth(policy.serviceId, policy)
      if (custom) {
        for (const [k, v] of Object.entries(custom.headers)) {
          headers[k] = v
          const bearerMatch = /^Bearer\s+(.+)$/iu.exec(v)
          if (bearerMatch?.[1]) secretValues.push(bearerMatch[1])
          else if (v.length >= 6) secretValues.push(v)
        }
        if (custom.secretValues) secretValues.push(...custom.secretValues)
      }
    }

    if (policy.apiKeyEnv && !headers.authorization && !headers['x-api-key']) {
      let secret = process.env[policy.apiKeyEnv]?.trim()
      if (!secret) {
        const homeConfig = await loadHomeConfig({
          env: { ...process.env, CORDISX_HOME: this.homeDir },
        }).catch(() => undefined)
        if (homeConfig) {
          const homeEnv = enabledHomeEnvironment(homeConfig.environmentVariables)
          secret = homeEnv[policy.apiKeyEnv]?.trim()
        }
      }
      if (secret) {
        secretValues.push(secret)
        if (policy.protocols.includes('anthropic-messages') && !policy.protocols.includes('openai-completions')) {
          headers['x-api-key'] = secret
        } else {
          headers.authorization = `Bearer ${secret}`
        }
      }
    }

    return { headers, secretValues }
  }

  /**
   * Forward an authorized OpenAI/Responses/Anthropic inference or model-list request to
   * the local/upstream model service on this owning node.
   *
   * Zero secrets, OAuth tokens, or cookies ever leave this owning node.
   */
  async forwardAuthorizedRequest(input: {
    readonly policy: MeshModelProxyExportPolicy
    readonly method: string
    readonly subpath: string
    readonly incomingHeaders: Readonly<Record<string, string | string[] | undefined>>
    readonly rawBody: Uint8Array
  }): Promise<{
    readonly status: number
    readonly contentType: string
    readonly headers: Readonly<Record<string, string>>
    readonly body: Uint8Array
  }> {
    if (!isAllowedModelProxySubpath(input.subpath)) {
      return {
        status: 403,
        contentType: 'application/json; charset=utf-8',
        headers: { 'cache-control': 'no-store' },
        body: Buffer.from(
          JSON.stringify({ ok: false, error: 'FORBIDDEN', reason: 'model-proxy-subpath-not-allowed' }),
          'utf8',
        ),
      }
    }

    const { headers: authHeaders, secretValues } = await this.resolveLocalUpstreamCredentials(input.policy)
    const forwardHeaders: Record<string, string> = {}
    for (const [rawKey, rawVal] of Object.entries(input.incomingHeaders)) {
      const key = rawKey.toLowerCase()
      if (STRIPPED_REQUEST_HEADERS.has(key)) continue
      if (typeof rawVal === 'string') forwardHeaders[key] = rawVal
      else if (Array.isArray(rawVal) && rawVal.length > 0) forwardHeaders[key] = rawVal.join(', ')
    }
    for (const [k, v] of Object.entries(authHeaders)) {
      forwardHeaders[k.toLowerCase()] = v
    }

    const targetUrl = `${input.policy.baseUrl}${input.subpath}`
    const controller = new AbortController()
    const timeoutMs = input.policy.timeoutMs ?? 60_000
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    timer.unref?.()

    try {
      const method = input.method.toUpperCase()
      const hasBody = method !== 'GET' && method !== 'HEAD' && input.rawBody.byteLength > 0
      const upstreamRes = await this.fetchImpl(targetUrl, {
        method,
        headers: forwardHeaders,
        ...(hasBody ? { body: Buffer.from(input.rawBody) } : {}),
        signal: controller.signal,
      })

      const safeHeaders: Record<string, string> = {
        'cache-control': 'no-store',
        'x-cordisx-mesh-proxy-tier': 'zero-secret-proxy',
      }
      upstreamRes.headers.forEach((value, key) => {
        const lower = key.toLowerCase()
        if (STRIPPED_RESPONSE_HEADERS.has(lower)) return
        if (lower === 'content-type' || lower === 'x-request-id' || lower === 'openai-processing-ms') {
          safeHeaders[lower] = scrubSecretsFromText(value, secretValues)
        }
      })

      const contentType = safeHeaders['content-type'] ?? 'application/json; charset=utf-8'
      const rawBytes = new Uint8Array(await upstreamRes.arrayBuffer())
      if (secretValues.length > 0 && (contentType.includes('json') || contentType.startsWith('text/'))) {
        const decoded = Buffer.from(rawBytes).toString('utf8')
        const scrubbed = scrubSecretsFromText(decoded, secretValues)
        return {
          status: upstreamRes.status,
          contentType,
          headers: safeHeaders,
          body: Buffer.from(scrubbed, 'utf8'),
        }
      }
      return {
        status: upstreamRes.status,
        contentType,
        headers: safeHeaders,
        body: rawBytes,
      }
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error)
      const safeMessage = scrubSecretsFromText(rawMessage, secretValues)
      return {
        status: 502,
        contentType: 'application/json; charset=utf-8',
        headers: { 'cache-control': 'no-store' },
        body: Buffer.from(
          JSON.stringify({ ok: false, error: 'UPSTREAM_UNREACHABLE', message: safeMessage }),
          'utf8',
        ),
      }
    } finally {
      clearTimeout(timer)
    }
  }
}

export function buildLocalExportViews(input: {
  readonly exports: readonly MeshModelProxyExportPolicy[]
  readonly self: Pick<MeshNodeDescriptor, 'nodeId' | 'displayName'>
}): readonly (MeshSharedModelServiceDescriptor & { readonly allowedZones: readonly MeshZoneId[] })[] {
  return input.exports.map(policy => ({
    ...toSharedModelServiceDescriptor({
      policy,
      originNodeId: input.self.nodeId,
      originDisplayName: input.self.displayName,
      zoneId: policy.allowedZones[0] ?? MESH_DEFAULT_ZONE_ID,
    }),
    allowedZones: [...policy.allowedZones],
  }))
}
