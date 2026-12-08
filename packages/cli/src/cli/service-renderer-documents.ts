import { settledDocumentReplacement } from './manager-document-write-settlement.js'
import { randomBytes } from 'node:crypto'
import { attachmentEqual } from '../launcher/renderer-lifecycle-peer.js'
import {
  type OwnerDocumentBindingRequest,
  ownerDocumentBridgeError,
  type OwnerDocumentPrincipalBinding,
  parseOwnerDocumentBindingRequest,
} from '../launcher/owner-document-rpc.js'
import { OwnerDocumentStore } from '../launcher/owner-document-store.js'
import { OwnerDraftFilesAuthority } from '../launcher/owner-draft-files-authority.js'
import type { PluginRuntimeMutation } from '../launcher/plugin-lifecycle-model.js'
import type { ManagerRendererChannel, ManagerRendererChannelContext } from './manager-renderer-sessions.js'
import type { ServiceRendererBootstrapEntry, ServiceRendererSnapshot } from './service-renderer-bootstrap-state.js'
import { MANAGER_DOCUMENT_REQUEST_BYTES } from '../independent-manager/owner-document-limits.js'
import type { ServiceRendererConfiguredPlugin } from './service-renderer-configured-plugin.js'
import type { ServiceRendererDevelopmentPlugin } from './service-renderer-development-plugin.js'

type Grant = {
  readonly token: string
  readonly alias: string
  readonly source: string
  readonly pluginId: string
  readonly moduleGeneration: string
  readonly entry: ServiceRendererBootstrapEntry
  readonly configured?: ServiceRendererConfiguredPlugin
  readonly development?: ServiceRendererDevelopmentPlugin
  readonly dataSource?: string
}

/** Owner-only mapping from one renderer's opaque plugin identity to durable documents. */
export class ServiceRendererDocuments {
  private readonly store: OwnerDocumentStore
  private readonly draftFiles: OwnerDraftFilesAuthority
  private readonly grants = new WeakMap<AbortSignal, Map<string, Grant>>()

  constructor(
    private readonly input: {
      readonly homeDir: string
      readonly profileId: string
      readonly generation: string
      readonly entries: Map<string, ServiceRendererBootstrapEntry>
      readonly current: (rendererId: string, entry: ServiceRendererBootstrapEntry) => boolean
      readonly snapshot: () => ServiceRendererSnapshot
    },
  ) {
    this.store = new OwnerDocumentStore(input.homeDir)
    this.draftFiles = new OwnerDraftFilesAuthority({
      homeDir: input.homeDir,
      profileId: input.profileId,
      generation: input.generation,
      secret: '',
      principalAllowed: () => false,
    })
  }

  private entry(context: ManagerRendererChannelContext): ServiceRendererBootstrapEntry | undefined {
    const entry = this.input.entries.get(context.rendererId)
    return entry && !context.signal.aborted && context.profileId === this.input.profileId
        && context.ownerGeneration === this.input.generation && entry.identityContext?.signal === context.signal
        && this.input.current(context.rendererId, entry)
      ? entry
      : undefined
  }

  private issue(
    context: ManagerRendererChannelContext,
    entry: ServiceRendererBootstrapEntry,
    alias: string,
    pluginId: string,
    moduleGeneration: string,
    configured?: ServiceRendererConfiguredPlugin,
    development?: ServiceRendererDevelopmentPlugin,
    dataSource?: string,
  ): OwnerDocumentPrincipalBinding {
    if (this.entry(context) !== entry || !entry.identity) throw new Error('renderer-documents-unavailable')
    const binding = configured?.permissionBinding({ ...context, admitted: true })
      ?? development?.binding({ ...context, admitted: true })
    if (
      binding && (binding.alias !== alias || binding.original.pluginId !== pluginId
        || binding.lease.moduleGeneration !== moduleGeneration)
    ) throw new Error('renderer-documents-unavailable')
    const source = binding?.original.source ?? entry.identity.resolveLifecycle(context, alias, pluginId).source
    let grants = this.grants.get(context.signal)
    if (!grants) {
      grants = new Map()
      this.grants.set(context.signal, grants)
      context.signal.addEventListener('abort', () => grants!.clear(), { once: true })
    }
    const prior = [...grants.values()].find(grant =>
      grant.entry === entry && grant.alias === alias && grant.source === source && grant.pluginId === pluginId
      && grant.moduleGeneration === moduleGeneration && grant.configured === configured
      && grant.development === development && grant.dataSource === dataSource
    )
    if (prior) return { source: alias, pluginId, moduleGeneration, token: prior.token }
    if (grants.size >= 1024) throw new Error('renderer-documents-unavailable')
    const token = randomBytes(32).toString('hex')
    grants.set(token, {
      token,
      alias,
      source,
      pluginId,
      moduleGeneration,
      entry,
      ...(configured === undefined ? {} : { configured }),
      ...(development === undefined ? {} : { development }),
      ...(dataSource === undefined ? {} : { dataSource }),
    })
    return { source: alias, pluginId, moduleGeneration, token }
  }

  initial(
    context: ManagerRendererChannelContext,
    entry: ServiceRendererBootstrapEntry,
  ): OwnerDocumentPrincipalBinding[] {
    if (!entry.snapshot || !entry.identity || !entry.identityAliases) throw new Error('renderer-documents-unavailable')
    const installed = entry.snapshot.active.plugins.flatMap(item => {
      if (entry.developmentPlugin?.pluginId === item.id) return []
      const alias = entry.identityAliases!.get(item.id)
      if (!item.enabled || entry.unavailableInstalledPlugins?.has(item.id)) return []
      if (!alias) throw new Error('renderer-documents-unavailable')
      return [this.issue(context, entry, alias, item.id, item.moduleGeneration)]
    })
    const configured = (entry.configuredPlugins ?? []).filter(plugin => plugin.modelCapable).map(plugin => {
      const binding = plugin.permissionBinding({ ...context, admitted: true })
      return this.issue(context, entry, binding.alias, plugin.pluginId, binding.lease.moduleGeneration, plugin)
    })
    const development = entry.developmentPlugin
    const devBinding = development?.binding({ ...context, admitted: true })
    if (development && (!devBinding || !entry.developmentDataSource)) throw new Error('renderer-documents-unavailable')
    const local = development && devBinding && entry.developmentDataSource
      ? [this.issue(
        context,
        entry,
        devBinding.alias,
        devBinding.original.pluginId,
        devBinding.lease.moduleGeneration,
        undefined,
        development,
        entry.developmentDataSource,
      )]
      : []
    return [...installed, ...configured, ...local]
  }

  candidate(
    context: ManagerRendererChannelContext,
    entry: ServiceRendererBootstrapEntry,
    mutation: PluginRuntimeMutation,
  ): OwnerDocumentPrincipalBinding[] {
    if (
      !entry.identity || !entry.pendingIdentity || entry.pendingIdentity.transactionId !== mutation.transactionId
      || !attachmentEqual(entry.pendingIdentity.candidate, mutation.candidate)
      || !entry.lifecycleTransition?.isCurrent()
    ) throw new Error('renderer-documents-unavailable')
    return mutation.affectedPluginIds.flatMap(id => {
      const item = mutation.candidate.plugins.find(plugin => plugin.id === id)
      if (!item?.enabled) return []
      const alias = entry.identity!.candidateAlias(context, mutation.transactionId, id)
      return [this.issue(context, entry, alias, id, item.moduleGeneration)]
    })
  }

  private allowed(context: ManagerRendererChannelContext, grant: Grant, write: boolean): boolean {
    try {
      const entry = this.entry(context)
      if (
        !entry || entry !== grant.entry || write && !context.admitted || !entry.bootstrapConfirmed || !entry.snapshot
        || grant.configured || !entry.identity || entry.lifecycleTransition || entry.channelTransition
        || !attachmentEqual(this.input.snapshot(), entry.snapshot)
      ) return false
      if (grant.development) {
        if (entry.developmentPlugin !== grant.development || entry.developmentDataSource !== grant.dataSource) {
          return false
        }
        const binding = grant.development.binding({ ...context, admitted: true })
        return entry.leases.includes(binding.lease) && binding.alias === grant.alias
          && binding.original.source === grant.source
          && binding.lease.moduleGeneration === grant.moduleGeneration
      }
      const plugin = entry.snapshot.active.plugins.find(item => item.id === grant.pluginId)
      if (!plugin?.enabled || plugin.moduleGeneration !== grant.moduleGeneration) return false
      return entry.identity.currentAlias(context, grant.pluginId) === grant.alias
        && entry.identity.resolveLifecycle(context, grant.alias, grant.pluginId).source === grant.source
    } catch {
      return false
    }
  }

  /** Resolve only a live, generation-bound Host principal for another owner capability. */
  principal(context: ManagerRendererChannelContext, token: string, options: { readonly initialRead?: true } = {}) {
    const grant = this.grants.get(context.signal)?.get(token)
    if (!grant) throw new Error('renderer-principal-unavailable')
    const entry = this.entry(context)
    const initialRead = options.initialRead === true && context.admitted !== true
    if (grant.development) {
      const development = grant.development
      const current = () => {
        try {
          if (
            !entry || this.entry(context) !== entry || grant.entry !== entry || !entry.bootstrapConfirmed
            || !entry.snapshot || entry.developmentPlugin !== development
            || entry.developmentDataSource !== grant.dataSource
            || entry.lifecycleTransition || entry.channelTransition || entry.pendingIdentity
            || !attachmentEqual(this.input.snapshot(), entry.snapshot)
            || context.admitted !== true && (!initialRead || !entry.releasePermissionFence)
          ) return false
          const binding = development.binding({ ...context, admitted: true })
          return entry.leases.includes(binding.lease) && binding.alias === grant.alias
            && binding.original.source === grant.source
            && binding.lease.moduleGeneration === grant.moduleGeneration
        } catch {
          return false
        }
      }
      if (!current()) throw new Error('renderer-principal-unavailable')
      return {
        kind: 'active' as const,
        identity: { id: grant.pluginId, source: grant.alias },
        ownerIdentity: { id: grant.pluginId, source: grant.source },
        moduleGeneration: grant.moduleGeneration,
        isCurrent: current,
      }
    }
    if (grant.configured) {
      const configured = grant.configured
      const current = () => {
        try {
          const next = this.entry(context)
          if (
            !entry || next !== entry || grant.entry !== entry || !entry.bootstrapConfirmed || !entry.snapshot
            || !entry.configuredPlugins?.includes(configured) || !entry.leases.includes(configured.lease)
            || entry.lifecycleTransition || entry.channelTransition || entry.pendingIdentity
            || !attachmentEqual(this.input.snapshot(), entry.snapshot)
            || context.admitted !== true && (!initialRead || !entry.releasePermissionFence)
          ) return false
          const binding = configured.permissionBinding({ ...context, admitted: true })
          return binding.alias === grant.alias && binding.original.source === grant.source
            && binding.lease.moduleGeneration === grant.moduleGeneration
        } catch {
          return false
        }
      }
      if (!current()) throw new Error('renderer-principal-unavailable')
      return {
        kind: 'active' as const,
        identity: { id: grant.pluginId, source: grant.alias },
        ownerIdentity: { id: grant.pluginId, source: grant.source },
        moduleGeneration: grant.moduleGeneration,
        isCurrent: current,
      }
    }
    const pending = entry?.pendingIdentity
    const item = pending?.candidate.plugins.find(plugin => plugin.id === grant.pluginId)
    const candidateCurrent = () => {
      try {
        const next = this.entry(context)
        if (
          !context.admitted || !entry || next !== entry || grant.entry !== entry || !pending || !item?.enabled
          || entry.pendingIdentity !== pending || !entry.lifecycleTransition?.isCurrent() || !entry.snapshot
          || !entry.identity || entry.channelTransition || !attachmentEqual(entry.snapshot.active, pending.previous)
          || item.moduleGeneration !== grant.moduleGeneration
          || entry.identity.candidateAlias(context, pending.transactionId, grant.pluginId) !== grant.alias
        ) return false
        const resolved = entry.identity.resolveLifecycle(context, grant.alias, grant.pluginId)
        return resolved.source === grant.source && resolved.digest === item.digest
      } catch {
        return false
      }
    }
    if (candidateCurrent()) {
      return {
        kind: 'candidate' as const,
        identity: { id: grant.pluginId, source: grant.alias },
        ownerIdentity: { id: grant.pluginId, source: grant.source },
        moduleGeneration: grant.moduleGeneration,
        transactionId: pending!.transactionId,
        digest: item!.digest,
        version: item!.version,
        isCurrent: candidateCurrent,
      }
    }
    const current = () => {
      const entry = this.entry(context)
      return !!grant && this.allowed(context, grant, !initialRead)
        && (!initialRead || !!entry?.releasePermissionFence && !entry.pendingIdentity)
    }
    if (!grant || !current()) throw new Error('renderer-principal-unavailable')
    return {
      kind: 'active' as const,
      identity: { id: grant.pluginId, source: grant.alias },
      ownerIdentity: { id: grant.pluginId, source: grant.source },
      moduleGeneration: grant.moduleGeneration,
      isCurrent: current,
    }
  }

  channel(): ManagerRendererChannel {
    return {
      prepare: (payload, context) => {
        if (typeof payload !== 'string' || Buffer.byteLength(payload) > 192 * 1024) {
          throw new Error('renderer-documents-unavailable')
        }
        const decoded: unknown = JSON.parse(payload)
        if (
          decoded && typeof decoded === 'object' && !Array.isArray(decoded)
          && (decoded as Record<string, unknown>).operation === 'draft-files'
        ) {
          const envelope = decoded as Record<string, unknown>
          const command = envelope.command
          if (
            Object.keys(envelope).some(key => !['version', 'requestId', 'token', 'operation', 'command'].includes(key))
            || envelope.version !== 1 || typeof envelope.token !== 'string' || !/^[a-f0-9]{64}$/u.test(envelope.token)
            || typeof envelope.requestId !== 'string' || !/^[A-Za-z0-9-]{1,96}$/u.test(envelope.requestId)
            || !command || typeof command !== 'object' || Array.isArray(command)
          ) throw new Error('renderer-documents-unavailable')
          const op = (command as Record<string, unknown>).operation
          if (!['list', 'read', 'put', 'move', 'remove'].includes(String(op))) {
            throw new Error('renderer-documents-unavailable')
          }
          const write = op !== 'list' && op !== 'read'
          const grant = this.grants.get(context.signal)?.get(envelope.token)
          const current = () => !!grant && this.allowed(context, grant, write)
          return {
            mode: write ? 'write' as const : 'read' as const,
            channelConfigurationIndependent: true,
            dispatch: async () => {
              const value = !grant || !current()
                ? { status: 'unavailable', code: 'owner-unavailable' }
                : await this.draftFiles.runForOwner(
                  {
                    profileId: context.profileId,
                    identity: { pluginId: grant.pluginId, source: grant.dataSource ?? grant.source },
                  },
                  current,
                  command,
                )
              const reply = { requestId: envelope.requestId, ok: true, value }
              // Never label a lost write receipt as a definite failure or completion.
              return write && (value as { status?: string }).status !== 'unknown'
                ? settledDocumentReplacement(reply)
                : reply
            },
          }
        }
        if (Buffer.byteLength(payload) > MANAGER_DOCUMENT_REQUEST_BYTES) {
          throw new Error('renderer-documents-unavailable')
        }
        const request: OwnerDocumentBindingRequest = parseOwnerDocumentBindingRequest(decoded)
        const grant = this.grants.get(context.signal)?.get(request.token)
        const current = () => !!grant && this.allowed(context, grant, request.operation === 'replace')
        if (!current()) {
          return {
            mode: 'read',
            dispatch: async () => ({ requestId: request.requestId, ok: true, value: ownerDocumentBridgeError() }),
          }
        }
        return {
          mode: request.operation === 'load' ? 'read' : 'write',
          channelConfigurationIndependent: true,
          dispatch: async () => {
            if (!current()) {
              const reply = { requestId: request.requestId, ok: true, value: ownerDocumentBridgeError() }
              return request.operation === 'replace' ? settledDocumentReplacement(reply) : reply
            }
            const scope = {
              profileId: context.profileId,
              identity: { pluginId: grant!.pluginId, source: grant!.dataSource ?? grant!.source },
            }
            const value = request.operation === 'load'
              ? await this.store.load(scope, request.documentId)
              : await this.store.replace({
                scope,
                documentId: request.documentId,
                expectedRevision: request.expectedRevision!,
                schemaVersion: request.schemaVersion!,
                value: request.value,
                commitAllowed: current,
              })
            // An accepted replacement may already be durable when the renderer
            // retires; never turn that receipt into a definite failure.
            const reply = {
              requestId: request.requestId,
              ok: true,
              value: request.operation === 'replace' && value.status === 'accepted' || current()
                ? value
                : ownerDocumentBridgeError(),
            }
            const settled = value.status === 'accepted' || value.status === 'conflict'
              || (value.status === 'unavailable' && value.code === 'stale-generation')
            return request.operation === 'replace' && settled ? settledDocumentReplacement(reply) : reply
          },
        }
      },
    }
  }
}
