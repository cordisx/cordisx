import { randomBytes } from 'node:crypto'
import { CORDISX_CAPABILITY_CATALOG_VERSION } from '../capability-risk-catalog.js'
import { domPermissionAuthorizationKeyV3 } from '../permission-model-v3.js'
import {
  type CordisXPersistedPermissionPolicyRecord,
  isAgentCreatePolicy,
  isPermissionPolicyRecordV2,
  isPermissionPolicyRecordV3,
  isPermissionPolicyRecordV4,
  normalizePersistedPermissionPolicyRecord,
  persistedPermissionRecordKey,
} from '../permission-persistence.js'
import { ownerDeclaredHostDomPolicy, ownerDeclaredRuntimePolicy } from './owner-adapter-runtime-declaration.js'
import { ownerDeclaredAgentRuntimePolicy } from './owner-agent-runtime-policy.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V4, type CordisXPluginManifestV4 } from '../permission-contracts.js'
import { normalizePluginManifest } from '../renderer/platform/platform-manifest.js'
import {
  isAgentPolicySessionDeclaration,
  isAgentRuntimePermission,
  manifestDeclarationsV2,
  manifestHostDomDeclarationsV4,
} from '../renderer/platform/platform-permission-types.js'
import {
  CORDISX_PLUGIN_MANIFEST_SCHEMA_V16,
  type CordisXPluginManifestV16,
  isChannelExactRequestDeclaration,
} from '../channel-exact-request-permissions.js'
import { isRuntimeExactRequestDeclaration } from '../runtime-exact-request-permissions.js'
import type { CordisXConfigPlugin } from '../launcher/config.js'
import { stagedPluginModulePath } from '../launcher/plugin-package.js'
import { pluginAffectedClosure } from '../launcher/plugin-activation.js'
import { attachmentEqual } from '../launcher/renderer-lifecycle-peer.js'
import type { CordisXPluginActivationItemV1, CordisXPluginActivationRecordV1 } from '../plugin-lifecycle-contracts.js'
import type { ManagerRendererChannelContext } from './manager-renderer-sessions.js'
import type { WebDevelopmentCandidate, WebDevelopmentGeneration } from '../launcher/web-development-generation.js'
import {
  inspectServiceRendererInitialPackage,
  loadServiceConfiguredArchive,
  loadServiceRendererInitialPackage,
  loadServiceRendererPackage,
} from './service-renderer-projection.js'

type IdentityBinding = {
  pluginId: string
  source: string
  digest: string
  manifest: unknown
  activation?: CordisXPluginActivationItemV1
  unavailable?: true
  current?: () => boolean
}
type CandidateIdentity = {
  readonly transactionId: string
  readonly candidate: CordisXPluginActivationRecordV1
  readonly aliases: ReadonlyMap<string, string>
  readonly bindings: ReadonlyMap<string, IdentityBinding>
}

/** Keep only owner-verified declarations that a policy-only Web graph can review. */
export function unavailableRendererPolicyManifest(value: unknown, pluginId: string) {
  const manifest = normalizePluginManifest(value, pluginId)
  const capabilities = manifest.schemaVersion === 1 ? [] : manifestDeclarationsV2(manifest).filter(declaration => {
    try {
      normalizePluginManifest({
        $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V4,
        schemaVersion: 4,
        id: pluginId,
        services: [],
        capabilities: [declaration],
      }, pluginId)
      return true
    } catch {
      return false
    }
  })
  const hostDom = manifest.schemaVersion === 1 ? [] : manifestHostDomDeclarationsV4(manifest)
  const exact = manifest.schemaVersion === 1
    ? []
    : manifest.capabilities.filter(item =>
      isRuntimeExactRequestDeclaration(item) || isChannelExactRequestDeclaration(item)
    )
  const agent = manifest.schemaVersion === 1 ? [] : manifest.capabilities.filter(item => {
    if (!isAgentRuntimePermission(item.name)) return false
    const scope = item.scope as Record<string, unknown>
    return isAgentPolicySessionDeclaration(item.name, scope)
  })
  return normalizePluginManifest({
    $schema: exact.length || hostDom.length || agent.length
      ? CORDISX_PLUGIN_MANIFEST_SCHEMA_V16
      : CORDISX_PLUGIN_MANIFEST_SCHEMA_V4,
    schemaVersion: exact.length || hostDom.length || agent.length ? 16 : 4,
    id: pluginId,
    services: [],
    capabilities: [...capabilities, ...hostDom, ...exact, ...agent],
  }, pluginId) as CordisXPluginManifestV4 | CordisXPluginManifestV16
}

/**
 * Owner-private reverse mapping. Neither source nor staged paths are sent to a renderer.
 * The owner must invalidate `isCurrent` on graph, policy, configuration, or service changes.
 */
export class ServiceRendererIdentityProjection {
  private readonly aliases = new Map<string, IdentityBinding>()
  private readonly plugins = new Map<string, string>()
  private candidate: CandidateIdentity | undefined
  private preparing: symbol | undefined
  private closed = false
  private readonly context: ManagerRendererChannelContext
  private readonly onAbort = () => this.close()

  constructor(
    private readonly input: {
      readonly homeDir: string
      readonly context: ManagerRendererChannelContext
      readonly isCurrent: (context: ManagerRendererChannelContext) => boolean
      readonly dynamicManagedServiceUI?: boolean
      /** Owner-only proof for a running service that Web exposes as settings-only. */
      readonly allowUnavailableService?: (item: CordisXPluginActivationItemV1, plugin: CordisXConfigPlugin) => boolean
    },
  ) {
    this.context = Object.freeze({ ...input.context })
    if (!this.current(input.context)) throw new Error('renderer-identity-unavailable')
    this.context.signal.addEventListener('abort', this.onAbort, { once: true })
    if (!this.current(input.context)) {
      this.close()
      throw new Error('renderer-identity-unavailable')
    }
  }

  private current(context: ManagerRendererChannelContext): boolean {
    try {
      return !this.closed && !context.signal.aborted && context.signal === this.context.signal
        && context.rendererId === this.context.rendererId && context.profileId === this.context.profileId
        && context.ownerGeneration === this.context.ownerGeneration && this.input.isCurrent(context) === true
        && [...this.aliases.values()].every(binding => binding.current?.() !== false)
    } catch {
      return false
    }
  }

  /** Issue only an opaque renderer alias for the owner's exact live source graph. */
  issueDevelopment(
    context: ManagerRendererChannelContext,
    owner: WebDevelopmentGeneration,
    candidate: WebDevelopmentCandidate,
  ): string {
    const build = candidate.build
    const valid = () => owner.acceptsContext(context) && owner.isCurrent(candidate)
    if (
      !this.current(context) || !valid() || !build.manifest || build.manifest.id !== build.id
      || this.aliases.size >= 256 || this.plugins.has(build.id)
    ) throw new Error('renderer-identity-unavailable')
    const alias = `file:///cordisx-local-dev/${randomBytes(32).toString('hex')}/${build.id}.js`
    this.aliases.set(alias, {
      pluginId: build.id,
      source: build.identitySource,
      digest: build.digest,
      manifest: structuredClone(build.manifest),
      current: valid,
    })
    this.plugins.set(build.id, alias)
    if (!this.current(context)) throw new Error('renderer-identity-unavailable')
    return alias
  }

  /** Call only with the exact configured plugin selected by the owner. */
  async issue(context: ManagerRendererChannelContext, plugin: CordisXConfigPlugin): Promise<string> {
    if (!this.current(context) || this.aliases.size >= 256 || this.plugins.has(plugin.id)) {
      throw new Error('renderer-identity-unavailable')
    }
    const captured = structuredClone(plugin)
    const staged = await loadServiceConfiguredArchive(this.input.homeDir, captured)
    if (!this.current(context) || this.plugins.has(captured.id) || this.aliases.size >= 256) {
      throw new Error('renderer-identity-unavailable')
    }
    const alias = `https://renderer.cordisx.invalid/plugin/${randomBytes(32).toString('hex')}`
    if (this.aliases.has(alias)) throw new Error('renderer-identity-unavailable')
    this.aliases.set(alias, {
      pluginId: captured.id,
      source: staged.identitySource,
      digest: staged.digest,
      manifest: structuredClone(staged.manifest.runtimeManifest),
    })
    this.plugins.set(captured.id, alias)
    return alias
  }

  /** Only the owner's exact activation and staged package can receive an alias. */
  async issueInstalled(
    context: ManagerRendererChannelContext,
    plugin: CordisXConfigPlugin,
    item: CordisXPluginActivationItemV1,
    options: { readonly unavailable?: true } = {},
  ): Promise<string> {
    if (!this.current(context) || this.aliases.size >= 256 || this.plugins.has(item.id)) {
      throw new Error('renderer-identity-unavailable')
    }
    const captured = structuredClone(item)
    const inspected = await inspectServiceRendererInitialPackage(this.input.homeDir, captured)
    const staged = inspected.staged
    if (
      !this.current(context) || this.plugins.has(captured.id) || this.aliases.size >= 256
      || (options.unavailable
        ? captured.enabled && !inspected.safeToOmit && !inspected.supported
          && this.input.allowUnavailableService?.(captured, plugin) !== true
        : !inspected.supported)
      || plugin.id !== captured.id || plugin.enabled !== captured.enabled || !plugin.package
      || plugin.entry !== stagedPluginModulePath(this.input.homeDir, captured.digest)
      || plugin.source !== staged.identitySource || !attachmentEqual(plugin.manifest, staged.manifest.runtimeManifest)
      || plugin.package.version !== captured.version || plugin.package.digest !== captured.digest
      || plugin.package.moduleGeneration !== captured.moduleGeneration
      || plugin.package.canonicalSource !== captured.canonicalSource
      || plugin.package.artifactIntegrity !== staged.artifactIntegrity
      || !attachmentEqual(plugin.package.dependencies, captured.dependencies)
    ) throw new Error('renderer-identity-unavailable')
    const alias = `https://renderer.cordisx.invalid/plugin/${randomBytes(32).toString('hex')}`
    if (this.aliases.has(alias)) throw new Error('renderer-identity-unavailable')
    this.aliases.set(alias, {
      pluginId: captured.id,
      source: staged.identitySource,
      digest: staged.digest,
      manifest: structuredClone(staged.manifest.runtimeManifest),
      activation: captured,
      ...(options.unavailable ? { unavailable: true } : {}),
    })
    this.plugins.set(captured.id, alias)
    return alias
  }

  /** Map the complete owner snapshot, retaining every non-identity field verbatim. */
  projectActivation(
    context: ManagerRendererChannelContext,
    active: CordisXPluginActivationRecordV1,
  ): CordisXPluginActivationRecordV1 {
    if (
      !this.current(context) || active.recordKind !== 'active' || active.profileId !== context.profileId
      || active.runtimeGeneration !== context.ownerGeneration || active.plugins.length !== this.plugins.size
    ) throw new Error('renderer-identity-unavailable')
    const plugins = active.plugins.map(item => {
      const alias = this.plugins.get(item.id)
      const original = alias === undefined ? undefined : this.aliases.get(alias)
      if (!alias || !original?.activation || !attachmentEqual(original.activation, item)) {
        throw new Error('renderer-identity-unavailable')
      }
      return { ...item, ...(item.canonicalSource === undefined ? {} : { canonicalSource: alias }) }
    })
    if (!this.current(context)) throw new Error('renderer-identity-unavailable')
    return { ...active, plugins }
  }

  /** Verify metadata membership without granting access to the owner's source identity. */
  assertInstalledProjection(
    context: ManagerRendererChannelContext,
    alias: string,
    item: CordisXPluginActivationItemV1,
  ): void {
    const value = this.current(context) ? this.aliases.get(alias) : undefined
    if (!value?.activation || value.pluginId !== item.id || !attachmentEqual(value.activation, item)) {
      throw new Error('renderer-identity-unavailable')
    }
  }

  /** Compare a catalog source without returning the private owner identity. */
  matchesSource(context: ManagerRendererChannelContext, alias: string, pluginId: string, source: string): boolean {
    const value = this.current(context) ? this.aliases.get(alias) : undefined
    if (!value || value.pluginId !== pluginId) throw new Error('renderer-identity-unavailable')
    return value.source === source
  }

  /**
   * Reserve a per-renderer identity for an owner-selected package change.
   * The caller still owns the lifecycle and profile
   * barriers; creating aliases does not grant admission or a permission.
   */
  async prepareCandidate(
    context: ManagerRendererChannelContext,
    input: {
      readonly transactionId: string
      readonly targetId: string
      readonly affectedPluginIds: readonly string[]
      readonly previous: CordisXPluginActivationRecordV1
      readonly candidate: CordisXPluginActivationRecordV1
    },
  ): Promise<{ previous: CordisXPluginActivationRecordV1; candidate: CordisXPluginActivationRecordV1 }> {
    if (!this.current(context) || this.preparing || this.candidate) throw new Error('renderer-identity-unavailable')
    const captured = structuredClone(input)
    const previous = this.projectActivation(context, captured.previous)
    const next = captured.candidate
    if (
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(captured.transactionId)
      || next.recordKind !== 'candidate' || next.transactionId !== captured.transactionId
      || next.profileId !== context.profileId || next.runtimeGeneration !== context.ownerGeneration
      || next.revision !== captured.previous.revision + 1 || next.lastGoodRevision !== captured.previous.revision
      || next.plugins.length > 256
    ) throw new Error('renderer-identity-unavailable')
    const before = new Map(captured.previous.plugins.map(item => [item.id, item]))
    const after = new Map(next.plugins.map(item => [item.id, item]))
    const changed = [...new Set([...before.keys(), ...after.keys()])].filter(id =>
      !attachmentEqual(before.get(id), after.get(id))
    )
    const affected = pluginAffectedClosure(captured.previous.plugins, next.plugins)
    if (
      after.size !== next.plugins.length || !changed.includes(captured.targetId)
      || affected.length !== captured.affectedPluginIds.length
      || new Set(captured.affectedPluginIds).size !== affected.length
      || affected.some(id => !captured.affectedPluginIds.includes(id))
    ) throw new Error('renderer-identity-unavailable')
    const unavailable = new Set(
      [...this.plugins].flatMap(([id, alias]) => this.aliases.get(alias)?.unavailable ? [id] : []),
    )
    if (changed.some(id => after.get(id)?.dependencies.some(dependency => unavailable.has(dependency.id)))) {
      throw new Error('renderer-identity-unavailable')
    }
    const reservation = Symbol('renderer-candidate-identity')
    this.preparing = reservation
    try {
      // Validate both the retiring and candidate generations against this owner's projection policy.
      const packages = new Map<string, Awaited<ReturnType<typeof loadServiceRendererPackage>>>()
      for (const id of changed) {
        for (const item of [before.get(id), after.get(id)]) {
          if (!item) continue
          packages.set(
            item.digest,
            this.input.dynamicManagedServiceUI
              ? await loadServiceRendererInitialPackage(this.input.homeDir, item)
              : await loadServiceRendererPackage(this.input.homeDir, item),
          )
        }
      }
      if (
        !this.current(context) || this.preparing !== reservation || this.candidate
        || !attachmentEqual(this.projectActivation(context, captured.previous), previous)
      ) throw new Error('renderer-identity-unavailable')
      const aliases = new Map<string, string>()
      const bindings = new Map<string, IdentityBinding>()
      for (const item of next.plugins) {
        const prior = before.get(item.id)
        const priorAlias = this.plugins.get(item.id)
        const priorBinding = priorAlias === undefined ? undefined : this.aliases.get(priorAlias)
        let alias: string
        let binding: IdentityBinding
        if (
          prior && priorAlias && priorBinding && prior.digest === item.digest
          && prior.canonicalSource === item.canonicalSource
        ) {
          alias = priorAlias
          binding = { ...priorBinding, activation: item }
        } else {
          const staged = packages.get(item.digest)
          if (!staged) throw new Error('renderer-identity-unavailable')
          do alias = `https://renderer.cordisx.invalid/plugin/${randomBytes(32).toString('hex')}`
          while (this.aliases.has(alias) || bindings.has(alias))
          binding = {
            pluginId: item.id,
            source: staged.identitySource,
            digest: staged.digest,
            manifest: structuredClone(staged.manifest.runtimeManifest),
            activation: item,
          }
        }
        if (bindings.has(alias)) throw new Error('renderer-identity-unavailable')
        aliases.set(item.id, alias)
        bindings.set(alias, binding)
      }
      const candidate = {
        ...next,
        plugins: next.plugins.map(item => ({
          ...item,
          ...(item.canonicalSource === undefined ? {} : { canonicalSource: aliases.get(item.id)! }),
        })),
      }
      this.candidate = { transactionId: captured.transactionId, candidate: next, aliases, bindings }
      return structuredClone({ previous, candidate })
    } finally {
      if (this.preparing === reservation) this.preparing = undefined
    }
  }

  /** Pair an unavailable alias only with its exact owner snapshot; mutation targets remain unavailable. */
  resolveLifecycle(
    context: ManagerRendererChannelContext,
    alias: string,
    pluginId: string,
    snapshotItem?: CordisXPluginActivationItemV1,
  ) {
    const value = this.current(context) ? this.candidate?.bindings.get(alias) ?? this.aliases.get(alias) : undefined
    if (
      !value || value.pluginId !== pluginId
      || value.unavailable && (!snapshotItem || !value.activation || !attachmentEqual(value.activation, snapshotItem))
    ) throw new Error('renderer-identity-unavailable')
    return { pluginId: value.pluginId, source: value.source, digest: value.digest }
  }

  candidateAlias(context: ManagerRendererChannelContext, transactionId: string, pluginId: string): string {
    const candidate = this.current(context) ? this.candidate : undefined
    const alias = candidate?.transactionId === transactionId ? candidate.aliases.get(pluginId) : undefined
    if (!alias) throw new Error('renderer-identity-unavailable')
    return alias
  }

  /** Re-read the exact owner-selected candidate before exporting any trust reference. */
  async candidateCertification(context: ManagerRendererChannelContext, transactionId: string, pluginId: string) {
    const candidate = this.current(context) ? this.candidate : undefined
    const alias = candidate?.transactionId === transactionId ? candidate.aliases.get(pluginId) : undefined
    const binding = alias && candidate?.bindings.get(alias)
    const item = candidate?.candidate.plugins.find(value => value.id === pluginId)
    if (!candidate || !alias || !binding || !item || !item.enabled || binding.unavailable) {
      throw new Error('renderer-identity-unavailable')
    }
    const staged = this.input.dynamicManagedServiceUI
      ? await loadServiceRendererInitialPackage(this.input.homeDir, item)
      : await loadServiceRendererPackage(this.input.homeDir, item)
    const current = () =>
      this.current(context) && this.candidate === candidate
      && candidate.aliases.get(pluginId) === alias && candidate.bindings.get(alias) === binding
    if (!current() || staged.identitySource !== binding.source || staged.digest !== binding.digest) {
      throw new Error('renderer-identity-unavailable')
    }
    return {
      alias,
      target: {
        source: binding.source,
        pluginId,
        version: item.version,
        integrity: staged.artifactIntegrity ?? staged.digest,
      },
      current,
    }
  }

  currentAlias(context: ManagerRendererChannelContext, pluginId: string): string {
    const alias = this.current(context) ? this.plugins.get(pluginId) : undefined
    if (!alias) throw new Error('renderer-identity-unavailable')
    return alias
  }

  /** Promote only the exact durable activation after all renderer receipts. */
  commitCandidate(
    context: ManagerRendererChannelContext,
    transactionId: string,
    active: CordisXPluginActivationRecordV1,
  ): void {
    const candidate = this.candidate
    if (!this.current(context) || !candidate || candidate.transactionId !== transactionId) {
      throw new Error('renderer-identity-unavailable')
    }
    const { transactionId: _transactionId, ...record } = candidate.candidate
    void _transactionId
    if (!attachmentEqual(active, { ...record, recordKind: 'active', lastGoodRevision: record.revision })) {
      throw new Error('renderer-identity-unavailable')
    }
    const bindings = active.plugins.map(item => {
      const alias = candidate.aliases.get(item.id)
      const binding = alias === undefined ? undefined : candidate.bindings.get(alias)
      if (!alias || !binding || !attachmentEqual(binding.activation, item)) {
        throw new Error('renderer-identity-unavailable')
      }
      return { alias, binding, item }
    })
    this.aliases.clear()
    this.plugins.clear()
    for (const { alias, binding, item } of bindings) {
      this.aliases.set(alias, { ...binding, activation: structuredClone(item) })
      this.plugins.set(item.id, alias)
    }
    this.candidate = undefined
  }

  /** A rejected or rolled-back candidate never becomes an ordinary identity. */
  cancelCandidate(context: ManagerRendererChannelContext, transactionId: string): void {
    if (!this.current(context)) throw new Error('renderer-identity-unavailable')
    if (this.candidate?.transactionId === transactionId) this.candidate = undefined
  }

  /** Resolve only inside the owner after authenticating this exact renderer session. */
  resolve(context: ManagerRendererChannelContext, alias: string, pluginId: string) {
    const value = this.current(context) ? this.aliases.get(alias) : undefined
    if (!value || value.unavailable || value.pluginId !== pluginId) throw new Error('renderer-identity-unavailable')
    return { pluginId: value.pluginId, source: value.source, digest: value.digest }
  }

  /** A read-only history lookup may include disabled or unavailable installed packages. */
  resolveHistory(
    context: ManagerRendererChannelContext,
    alias: string,
    item: CordisXPluginActivationItemV1,
  ): { readonly id: string; readonly source: string } {
    const value = this.current(context) ? this.aliases.get(alias) : undefined
    if (!value?.activation || value.pluginId !== item.id || !attachmentEqual(value.activation, item)) {
      throw new Error('renderer-identity-unavailable')
    }
    return { id: item.id, source: value.source }
  }

  /** Project only reviewable declarations, never the unavailable plugin's code or services. */
  unavailablePolicyManifest(
    context: ManagerRendererChannelContext,
    alias: string,
    item: CordisXPluginActivationItemV1,
  ): CordisXPluginManifestV4 | CordisXPluginManifestV16 {
    const value = this.current(context) ? this.aliases.get(alias) : undefined
    if (!value?.unavailable || !value.activation || !attachmentEqual(value.activation, item) || !item.enabled) {
      throw new Error('renderer-identity-unavailable')
    }
    return unavailableRendererPolicyManifest(value.manifest, item.id)
  }

  /** Project only owner-approved Manager UI and exact declared runtime policies. */
  projectManagerPolicies(
    context: ManagerRendererChannelContext,
    alias: string,
    pluginId: string,
    records: readonly CordisXPersistedPermissionPolicyRecord[],
    unavailableItem?: CordisXPluginActivationItemV1,
  ): readonly CordisXPersistedPermissionPolicyRecord[] {
    const original = unavailableItem === undefined
      ? this.resolve(context, alias, pluginId)
      : this.resolveLifecycle(context, alias, pluginId, unavailableItem)
    const manifest = this.aliases.get(alias)?.manifest
    const permissionManifest = unavailableItem === undefined
      ? undefined
      : this.unavailablePolicyManifest(context, alias, unavailableItem)
    if (records.length > 4096) throw new Error('renderer-identity-unavailable')
    const projected: CordisXPersistedPermissionPolicyRecord[] = []
    const keys = new Set<string>()
    for (const raw of records) {
      const record = normalizePersistedPermissionPolicyRecord(raw)
      if (
        record.key.profileId !== context.profileId
        || record.key.identity.pluginId !== pluginId || record.key.identity.source !== original.source
        || !(isPermissionPolicyRecordV2(record)
          ? ownerDeclaredRuntimePolicy({ manifest, pluginId, record })
            && (permissionManifest === undefined
              || ownerDeclaredRuntimePolicy({ manifest: permissionManifest, pluginId, record }))
          : isAgentCreatePolicy(record)
          ? ownerDeclaredAgentRuntimePolicy({ manifest, pluginId, record })
            && (permissionManifest === undefined
              || ownerDeclaredAgentRuntimePolicy({ manifest: permissionManifest, pluginId, record }))
          : isPermissionPolicyRecordV4(record)
          ? (ownerDeclaredHostDomPolicy({ manifest, pluginId, record })
            || ownerDeclaredAgentRuntimePolicy({ manifest, pluginId, record }))
            && (permissionManifest === undefined
              || ownerDeclaredHostDomPolicy({ manifest: permissionManifest, pluginId, record })
              || ownerDeclaredAgentRuntimePolicy({ manifest: permissionManifest, pluginId, record }))
          : permissionManifest === undefined && isPermissionPolicyRecordV3(record)
            && record.key.capability === 'ui.extension-points.render'
            && record.key.scope.extensionPoints?.length === 1
            && ['manager.settings.navigation-items', 'manager.content'].includes(record.key.scope.extensionPoints[0]!))
      ) continue
      const value = normalizePersistedPermissionPolicyRecord({
        ...record,
        key: { ...record.key, identity: { ...record.key.identity, source: alias } },
      })
      const key = persistedPermissionRecordKey(value)
      if (keys.has(key)) throw new Error('renderer-identity-unavailable')
      keys.add(key)
      projected.push(value)
    }
    if (!this.current(context)) throw new Error('renderer-identity-unavailable')
    return projected
  }

  /** Resolve a renderer-local policy to the owner-selected source.
   * This only resolves identity; the caller must separately authorize and
   * coordinate the exact write across every policy consumer.
   */
  resolveManagerPolicies(
    context: ManagerRendererChannelContext,
    alias: string,
    pluginId: string,
    records: readonly unknown[],
    unavailableItem?: CordisXPluginActivationItemV1,
  ): readonly CordisXPersistedPermissionPolicyRecord[] {
    if (context.admitted !== true || !Array.isArray(records) || records.length < 1 || records.length > 24) {
      throw new Error('renderer-identity-unavailable')
    }
    const original = unavailableItem === undefined
      ? this.resolve(context, alias, pluginId)
      : this.resolveLifecycle(context, alias, pluginId, unavailableItem)
    const manifest = this.aliases.get(alias)?.manifest
    const permissionManifest = unavailableItem === undefined
      ? undefined
      : this.unavailablePolicyManifest(context, alias, unavailableItem)
    const resolved: CordisXPersistedPermissionPolicyRecord[] = []
    const keys = new Set<string>()
    for (const raw of records) {
      const record = normalizePersistedPermissionPolicyRecord(raw)
      if (
        records.length > 2 && !isPermissionPolicyRecordV2(record) && !isPermissionPolicyRecordV4(record)
          && !isAgentCreatePolicy(record)
        || record.key.profileId !== context.profileId
        || record.key.identity.pluginId !== pluginId || record.key.identity.source !== alias
      ) throw new Error('renderer-identity-unavailable')
      if (isPermissionPolicyRecordV2(record)) {
        if (
          !ownerDeclaredRuntimePolicy({ manifest, pluginId, record })
          || permissionManifest !== undefined
            && !ownerDeclaredRuntimePolicy({ manifest: permissionManifest, pluginId, record })
        ) {
          throw new Error('renderer-identity-unavailable')
        }
      } else if (isAgentCreatePolicy(record)) {
        if (
          !ownerDeclaredAgentRuntimePolicy({ manifest, pluginId, record })
          || permissionManifest !== undefined
            && !ownerDeclaredAgentRuntimePolicy({ manifest: permissionManifest, pluginId, record })
        ) throw new Error('renderer-identity-unavailable')
      } else if (isPermissionPolicyRecordV4(record)) {
        if (
          !(ownerDeclaredHostDomPolicy({ manifest, pluginId, record })
            || ownerDeclaredAgentRuntimePolicy({ manifest, pluginId, record }))
          || permissionManifest !== undefined
            && !(ownerDeclaredHostDomPolicy({ manifest: permissionManifest, pluginId, record })
              || ownerDeclaredAgentRuntimePolicy({ manifest: permissionManifest, pluginId, record }))
        ) throw new Error('renderer-identity-unavailable')
      } else {
        if (
          permissionManifest !== undefined || !isPermissionPolicyRecordV3(record)
          || record.key.capability !== 'ui.extension-points.render'
          || record.key.scope.extensionPoints?.length !== 1
          || !['manager.settings.navigation-items', 'manager.content'].includes(record.key.scope.extensionPoints[0]!)
        ) throw new Error('renderer-identity-unavailable')
        const expected = domPermissionAuthorizationKeyV3({
          profileId: context.profileId,
          identity: { source: alias, pluginId },
          pointId: record.key.scope.extensionPoints[0]!,
          catalogVersion: CORDISX_CAPABILITY_CATALOG_VERSION,
        })
        if (record.key.securityFingerprint !== expected.securityFingerprint) {
          throw new Error('renderer-identity-unavailable')
        }
      }
      const value = normalizePersistedPermissionPolicyRecord({
        ...record,
        key: { ...record.key, identity: { ...record.key.identity, source: original.source } },
      })
      const key = persistedPermissionRecordKey(value)
      if (keys.has(key)) throw new Error('renderer-identity-unavailable')
      keys.add(key)
      resolved.push(value)
    }
    if (!this.current(context)) throw new Error('renderer-identity-unavailable')
    return resolved
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.context.signal.removeEventListener('abort', this.onAbort)
    this.preparing = undefined
    this.candidate = undefined
    this.aliases.clear()
    this.plugins.clear()
  }
}
