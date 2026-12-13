import type { SharedProfilePermissionFence } from '../config/profile-permission-fence.js'
import { ServiceRendererLifecycle } from '../launcher/service-renderer-lifecycle.js'
import type { CordisXPersistedPermissionPolicyRecord } from '../permission-persistence.js'
import type { ManagerOriginFence } from './manager-origin-fence.js'
import type { ManagerRendererReadLifetimes } from './manager-renderer-read-lifetimes.js'
import type { ManagerRendererChannelContext } from './manager-renderer-sessions.js'
import type { OwnerRendererLifecycle } from './owner-renderer-lifecycle.js'
import type {
  ServiceRendererBootstrapEntry,
  ServiceRendererConfiguredChannelInput,
} from './service-renderer-bootstrap-state.js'
import {
  reserveServiceRendererPermissionHandoff,
  type ServiceRendererPermissionConsumerFence,
} from './service-renderer-permission-handoff.js'
import type { ServiceRendererParticipants } from './service-renderer-participant.js'
import { installedManagerPermissionTarget, type ManagerPolicyTarget } from './service-renderer-installed-permission.js'
import { configuredManagerPermissionTarget } from './service-renderer-configured-permission.js'
import { attachmentEqual } from '../launcher/renderer-lifecycle-peer.js'
import { ServiceRendererRuntimeGrants } from './service-renderer-runtime-grants.js'
import { developmentManagerPermissionTarget } from './service-renderer-development-permission-target.js'
import type { WebDevelopmentCandidate, WebDevelopmentGeneration } from '../launcher/web-development-generation.js'

export interface ServiceRendererPermissionEvidence {
  readonly kind: ManagerPolicyTarget['kind']
  readonly identity: { readonly id: string; readonly source: string }
  readonly ownerIdentity: { readonly id: string; readonly source: string }
  readonly moduleGeneration: string
  readonly digest: `sha256:${string}`
  readonly artifact: { readonly version: string; readonly integrity: `sha256:${string}` }
  readonly policyOnly?: true
  /** Owner-private source evidence, never a renderer-provided claim. */
  readonly development?: {
    readonly owner: WebDevelopmentGeneration
    readonly candidate: WebDevelopmentCandidate
    readonly dataSource: string
  }
  readonly policies: readonly CordisXPersistedPermissionPolicyRecord[]
  isCurrent(): boolean
  validateAgentRuntime?(record: CordisXPersistedPermissionPolicyRecord): boolean
  requiresOwnedAgentSession?(record: CordisXPersistedPermissionPolicyRecord): boolean
}

/** Owner-private access to exact renderer-projected policy targets. */
export class ServiceRendererPermissionAccess {
  readonly runtimeOnceGrants = new ServiceRendererRuntimeGrants()
  private readonly issuedEvidence = new WeakSet<ServiceRendererPermissionEvidence>()
  constructor(
    private readonly input: {
      readonly profileId: string
      readonly generation: string
      readonly configuredPolicyEnabled: boolean
      readonly configuredPluginPolicyEnabled: boolean
      readonly installedPolicyEnabled: boolean
      readonly channel: () => ServiceRendererConfiguredChannelInput | undefined
      readonly permissionFence: SharedProfilePermissionFence | undefined
      readonly entries: Map<string, ServiceRendererBootstrapEntry>
      readonly participants: ServiceRendererParticipants
      readonly lifecycle: OwnerRendererLifecycle
      readonly readLifetimes: ManagerRendererReadLifetimes
      readonly policies: () => Promise<readonly CordisXPersistedPermissionPolicyRecord[]>
      readonly current: (rendererId: string, entry: ServiceRendererBootstrapEntry) => boolean
    },
  ) {}

  /** True when the renderer completed a filtered guest-readonly bootstrap on this owner. */
  isGuestReadOnly(context: ManagerRendererChannelContext): boolean {
    const entry = this.input.entries.get(context.rendererId)
    return entry?.guestReadOnly === true && entry.bootstrapConfirmed === true
      && !context.signal.aborted && context.profileId === this.input.profileId
      && context.ownerGeneration === this.input.generation && this.input.current(context.rendererId, entry)
  }

  /** Hold the same profile policy fence for an admitted native adapter. */
  async acquireAdapterPermissionFence(): Promise<() => Promise<void>> {
    if (!this.input.permissionFence) throw new Error('renderer-permission-handoff-unavailable')
    return await this.input.permissionFence.acquire()
  }

  private entry(context: ManagerRendererChannelContext): ServiceRendererBootstrapEntry {
    const entry = this.input.entries.get(context.rendererId)
    if (
      !entry?.bootstrapConfirmed || !entry.policies || context.admitted !== true || context.signal.aborted
      || context.profileId !== this.input.profileId || context.ownerGeneration !== this.input.generation
      || entry.peer.identity.rendererId !== context.rendererId || !this.input.current(context.rendererId, entry)
      || entry.lifecycleTransition && !entry.lifecycleTransition.isCurrent()
      || entry.channelTransition && !entry.channelTransition.isCurrent()
    ) throw new Error('renderer-permission-handoff-unavailable')
    return entry
  }

  snapshot(context: ManagerRendererChannelContext): readonly CordisXPersistedPermissionPolicyRecord[] {
    return structuredClone(this.entry(context).policies!)
  }

  /** IDs only; exact aliases and artifacts are resolved through owner evidence. */
  certifiedCandidateIds(context: ManagerRendererChannelContext): readonly string[] {
    const entry = this.entry(context)
    return [
      ...new Set([
        ...(entry.identityAliases?.keys() ?? []),
        ...(entry.configuredPlugins?.map(plugin => plugin.pluginId) ?? []),
        ...(entry.configuredChannel ? ['channel'] : []),
      ]),
    ].filter(pluginId => pluginId !== entry.developmentPlugin?.pluginId).sort()
  }

  async candidateCertification(context: ManagerRendererChannelContext) {
    const entry = this.entry(context)
    const pending = entry.pendingIdentity
    const identity = entry.identity
    if (!pending || !identity || !entry.identityContext || entry.identityContext.signal !== context.signal) {
      return undefined
    }
    const changed = pending.candidate.plugins.filter(item => {
      const before = pending.previous.plugins.find(value => value.id === item.id)
      return item.enabled && !attachmentEqual(before, item)
    })
    const result = []
    for (const item of changed) {
      try {
        const evidence = await identity.candidateCertification(context, pending.transactionId, item.id)
        if (entry.pendingIdentity !== pending || entry.identity !== identity || !evidence.current()) {
          throw new Error('renderer-permission-handoff-unavailable')
        }
        result.push(evidence)
      } catch {
        throw new Error('renderer-permission-handoff-unavailable')
      }
    }
    return result
  }

  /** A bootstrap may resolve an owner-verified read policy without writing persistent policy. */
  initialModel(context: ManagerRendererChannelContext, pluginId: string) {
    const entry = this.input.entries.get(context.rendererId)
    if (
      context.admitted === true || !this.input.permissionFence
      || !entry?.bootstrapConfirmed || !entry.releasePermissionFence || !entry.policies
      || context.signal.aborted || context.profileId !== this.input.profileId
      || context.ownerGeneration !== this.input.generation || entry.peer.identity.rendererId !== context.rendererId
      || !this.input.current(context.rendererId, entry) || entry.lifecycleTransition || entry.channelTransition
      || entry.pendingIdentity
    ) throw new Error('renderer-permission-handoff-unavailable')
    const configured = entry.configuredPlugins?.filter(plugin => plugin.pluginId === pluginId) ?? []
    const target = entry.developmentPlugin?.pluginId === pluginId
      ? developmentManagerPermissionTarget({
        entry,
        context,
        lifecycle: this.input.lifecycle,
        current: () => this.input.current(context.rendererId, entry),
        initialRead: true,
      })
      : entry.identityAliases?.has(pluginId) && this.input.installedPolicyEnabled
      ? installedManagerPermissionTarget({
        entry,
        context,
        pluginId,
        lifecycle: this.input.lifecycle,
        current: () => this.input.current(context.rendererId, entry),
        initialRead: true,
      })
      : this.input.configuredPluginPolicyEnabled && configured.length === 1
      ? configuredManagerPermissionTarget({
        entry,
        context,
        plugin: configured[0]!,
        lifecycle: this.input.lifecycle,
        current: () => this.input.current(context.rendererId, entry),
        initialRead: true,
      })
      : undefined
    if (!target || target.policyOnly) throw new Error('renderer-permission-handoff-unavailable')
    const snapshot = structuredClone(entry.policies)
    const isCurrent = () =>
      target.isCurrent() && entry.policies !== undefined
      && attachmentEqual(entry.policies, snapshot)
    const evidence: ServiceRendererPermissionEvidence = {
      ...target.project([]),
      kind: target.kind,
      artifact: target.artifact,
      ownerIdentity: target.ownerIdentity,
      digest: target.digest,
      ...(entry.developmentPlugin?.pluginId === pluginId
        ? { development: entry.developmentPlugin.binding({ ...context, admitted: true }) }
        : {}),
      isCurrent,
    }
    return {
      evidence,
      snapshot,
      isCurrent,
      verifyCurrent: async () => isCurrent() && attachmentEqual(await this.input.policies(), snapshot) && isCurrent(),
    }
  }

  resolve(records: readonly CordisXPersistedPermissionPolicyRecord[], context: ManagerRendererChannelContext) {
    const pluginId = records[0]?.key.identity.pluginId
    if (!pluginId || records.some(record => record.key.identity.pluginId !== pluginId)) {
      throw new Error('renderer-permission-handoff-unavailable')
    }
    return this.target(context, pluginId).resolve(records)
  }

  project(
    records: readonly CordisXPersistedPermissionPolicyRecord[],
    context: ManagerRendererChannelContext,
    pluginId = 'channel',
  ) {
    return this.target(context, pluginId).project(records).policies
  }

  evidence(context: ManagerRendererChannelContext, pluginId = 'channel'): ServiceRendererPermissionEvidence {
    const entry = this.entry(context)
    const target = this.target(context, pluginId)
    const evidence: ServiceRendererPermissionEvidence = {
      ...target.project([]),
      kind: target.kind,
      artifact: target.artifact,
      ...(target.policyOnly ? { policyOnly: true as const } : {}),
      ownerIdentity: target.ownerIdentity,
      digest: target.digest,
      ...(entry.developmentPlugin?.pluginId === pluginId
        ? { development: entry.developmentPlugin.binding(context) }
        : {}),
      isCurrent: target.isCurrent,
      validateAgentRuntime: record => {
        try {
          const projected = target.project([record]).policies
          return projected.length === 1 && attachmentEqual(target.resolve(projected), [record]) && target.isCurrent()
        } catch {
          return false
        }
      },
      ...(target.requiresOwnedAgentSession === undefined
        ? {}
        : { requiresOwnedAgentSession: target.requiresOwnedAgentSession }),
    }
    Object.freeze(evidence.ownerIdentity)
    Object.freeze(evidence.identity)
    Object.freeze(evidence.artifact)
    Object.freeze(evidence)
    this.issuedEvidence.add(evidence)
    return evidence
  }

  isCurrentEvidence(evidence: ServiceRendererPermissionEvidence): boolean {
    try {
      return this.issuedEvidence.has(evidence) && evidence.isCurrent() === true
    } catch {
      return false
    }
  }

  /** History is read-only and remains visible when an installed plugin is disabled. */
  historyIdentity(context: ManagerRendererChannelContext, pluginId: string): {
    readonly ownerIdentity: { readonly id: string; readonly source: string }
    readonly artifact: { readonly digest: `sha256:${string}`; readonly version: string }
    isCurrent(): boolean
  } {
    const entry = this.entry(context)
    const alias = entry.identityAliases?.get(pluginId)
    if (!alias) {
      const evidence = this.evidence(context, pluginId)
      return {
        ownerIdentity: evidence.ownerIdentity,
        artifact: { digest: evidence.digest, version: evidence.artifact.version },
        isCurrent: () => this.isCurrentEvidence(evidence),
      }
    }
    const identity = entry.identity
    const snapshot = entry.snapshot
    const item = snapshot?.active.plugins.find(plugin => plugin.id === pluginId)
    if (!identity || !snapshot || !item || !attachmentEqual(snapshot, this.input.lifecycle.snapshot())) {
      throw new Error('renderer-permission-history-unavailable')
    }
    const ownerIdentity = Object.freeze(identity.resolveHistory(context, alias, item))
    const current = () => {
      try {
        return this.entry(context) === entry && entry.identity === identity && entry.snapshot === snapshot
          && entry.identityAliases?.get(pluginId) === alias
          && attachmentEqual(snapshot, this.input.lifecycle.snapshot())
          && attachmentEqual(ownerIdentity, identity.resolveHistory(context, alias, item))
      } catch {
        return false
      }
    }
    if (!current()) throw new Error('renderer-permission-history-unavailable')
    return Object.freeze({
      ownerIdentity,
      artifact: { digest: item.digest, version: item.version },
      isCurrent: current,
    })
  }

  private target(context: ManagerRendererChannelContext, pluginId: string): ManagerPolicyTarget {
    const entry = this.entry(context)
    if (entry.developmentPlugin?.pluginId === pluginId) {
      return developmentManagerPermissionTarget({
        entry,
        context,
        lifecycle: this.input.lifecycle,
        current: () => this.input.current(context.rendererId, entry),
      })
    }
    if (entry.identityAliases?.has(pluginId)) {
      if (!this.input.installedPolicyEnabled) throw new Error('renderer-permission-handoff-unavailable')
      return installedManagerPermissionTarget({
        entry,
        context,
        pluginId,
        lifecycle: this.input.lifecycle,
        current: () => this.input.current(context.rendererId, entry),
      })
    }
    const plugins = entry.configuredPlugins?.filter(plugin => plugin.pluginId === pluginId) ?? []
    if (plugins.length > 0) {
      if (!this.input.configuredPluginPolicyEnabled || plugins.length !== 1) {
        throw new Error('renderer-permission-handoff-unavailable')
      }
      return configuredManagerPermissionTarget({
        entry,
        context,
        plugin: plugins[0]!,
        lifecycle: this.input.lifecycle,
        current: () => this.input.current(context.rendererId, entry),
      })
    }
    const configured = entry.configuredChannel
    const channel = this.input.channel()
    if (
      !this.input.configuredPolicyEnabled || pluginId !== 'channel'
      || !configured?.isPermissionContextCurrent(context) || !channel?.plugin.source
      || !channel.plugin.configuredArchiveDigest
    ) throw new Error('renderer-permission-handoff-unavailable')
    const projection = configured.projectPermissionPolicies([])
    const ownerIdentity = Object.freeze({ id: 'channel', source: channel.plugin.source })
    const artifact = Object.freeze(configured.permissionArtifact(context))
    const digest = channel.plugin.configuredArchiveDigest
    const current = () =>
      this.input.current(context.rendererId, entry) && entry.configuredChannel === configured
      && this.input.channel() === channel && configured.isPermissionContextCurrent(context)
    return Object.freeze({
      kind: 'configured-channel' as const,
      identity: Object.freeze({ ...projection.identity }),
      ownerIdentity,
      moduleGeneration: projection.moduleGeneration,
      digest,
      artifact,
      isCurrent: current,
      project(records: readonly CordisXPersistedPermissionPolicyRecord[]) {
        if (!current()) throw new Error('renderer-permission-handoff-unavailable')
        const value = configured.projectPermissionPolicies(records)
        if (
          !current() || !attachmentEqual(value.identity, projection.identity)
          || value.moduleGeneration !== projection.moduleGeneration
        ) {
          throw new Error('renderer-permission-handoff-unavailable')
        }
        return value
      },
      resolve(records: readonly CordisXPersistedPermissionPolicyRecord[]) {
        if (!current()) throw new Error('renderer-permission-handoff-unavailable')
        const value = configured.resolvePermissionPolicies(context, records)
        if (!current()) throw new Error('renderer-permission-handoff-unavailable')
        return value
      },
    })
  }

  async reserve(
    origin: ManagerOriginFence,
    context: ManagerRendererChannelContext,
    requestId: string,
    expected: readonly CordisXPersistedPermissionPolicyRecord[],
    updates: readonly CordisXPersistedPermissionPolicyRecord[],
    consumers: ServiceRendererPermissionConsumerFence,
    adapterTarget?: ManagerPolicyTarget,
    lifecycleReview?: true,
  ) {
    if (!(this.input.lifecycle instanceof ServiceRendererLifecycle)) {
      try {
        consumers.fence()
      } catch { /* the reservation remains unavailable */ }
      try {
        origin.fence()
      } catch { /* the reservation remains unavailable */ }
      throw new Error('renderer-permission-handoff-unavailable')
    }
    const handoff = await reserveServiceRendererPermissionHandoff(
      {
        profileId: this.input.profileId,
        generation: this.input.generation,
        channel: this.input.channel(),
        permissionFence: this.input.permissionFence,
        entries: this.input.entries,
        participants: this.input.participants,
        lifecycle: this.input.lifecycle,
        readLifetimes: this.input.readLifetimes,
        policies: this.input.policies,
        current: this.input.current,
        target: (context, pluginId) => this.target(context, pluginId),
      },
      origin,
      context,
      requestId,
      expected,
      updates,
      consumers,
      adapterTarget,
      lifecycleReview,
    )
    return {
      ...handoff,
      run: async <T>(action: () => Promise<T>): Promise<T> =>
        await handoff.run(async () => {
          this.runtimeOnceGrants.invalidateForPolicyMutation(updates)
          return await action()
        }),
    }
  }
}
