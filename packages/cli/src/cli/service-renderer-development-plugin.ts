import type { CordisXPersistedPermissionPolicyRecord } from '../permission-persistence.js'
import { normalizePersistedPermissionPolicyRecord, persistedPermissionRecordKey } from '../permission-persistence.js'
import type { CordisXConfigPlugin } from '../launcher/config.js'
import type { WebDevelopmentCandidate, WebDevelopmentGeneration } from '../launcher/web-development-generation.js'
import type { PluginGenerationGraphLease } from '../launcher/plugin-generation-artifact-server.js'
import { createStandaloneRuntimeGraph } from '../launcher/standalone-runtime-graph.js'
import type { ManagerRendererGraph } from '../independent-manager/graph-stage-loader.js'
import type { ManagerRendererChannelContext } from './manager-renderer-sessions.js'
import { ServiceRendererIdentityProjection } from './service-renderer-identity.js'
import { managerRouteSource } from './manager-route-source.js'
import { attachmentEqual } from '../launcher/renderer-lifecycle-peer.js'
import type { CordisXPluginActivationItemV1 } from '../plugin-lifecycle-contracts.js'

/** One authenticated Web document's view of a Launcher-selected source generation. */
export class ServiceRendererDevelopmentPlugin {
  private identity: ServiceRendererIdentityProjection | undefined
  private bound: ManagerRendererChannelContext | undefined
  private alias: string | undefined
  private closed = false

  constructor(
    private readonly input: {
      readonly homeDir: string
      readonly owner: WebDevelopmentGeneration
      readonly candidate: WebDevelopmentCandidate
      readonly lease: PluginGenerationGraphLease
      /** Source identity of the owner-selected installed configuration, used only for navigation continuity. */
      readonly dataSource: string
      readonly installed?: CordisXPluginActivationItemV1
      readonly config: unknown
      readonly current: () => boolean
    },
  ) {}

  isCurrent(): boolean {
    return !this.closed && this.input.current()
      && this.input.owner.isRendererLease(this.input.candidate, this.input.lease)
  }

  get pluginId(): string {
    return this.input.candidate.build.id
  }

  async project(
    context: ManagerRendererChannelContext,
    graph: ManagerRendererGraph,
    origin: string,
    policies: readonly CordisXPersistedPermissionPolicyRecord[],
  ) {
    const { owner, candidate } = this.input
    const { build } = candidate
    if (
      !this.isCurrent() || !owner.acceptsContext(context) || this.identity || !build.manifest
      || graph.pluginId !== build.id || graph.moduleGeneration !== candidate.generation
      || graph.entryUrl.slice(graph.baseUrl.length) !== this.input.lease.entryUrl.slice(this.input.lease.baseUrl.length)
      || !attachmentEqual(
        graph.initialStyleUrls.map(url => url.slice(graph.baseUrl.length)),
        this.input.lease.initialStyleUrls.map(url => url.slice(this.input.lease.baseUrl.length)),
      )
    ) throw new Error('renderer-development-plugin-unavailable')
    const identity = new ServiceRendererIdentityProjection({
      homeDir: this.input.homeDir,
      context,
      isCurrent: () => this.isCurrent(),
    })
    this.identity = identity
    try {
      const alias = identity.issueDevelopment(context, owner, candidate)
      if (!this.isCurrent()) throw new Error('renderer-development-plugin-unavailable')
      this.bound = Object.freeze({ ...context })
      this.alias = alias
      // Preserve exact explicit denials from the selected prior profile source.
      // Persistent allows do not cross into the separate development identity.
      const inheritedDenials = policies.filter(policy =>
        policy.policy === 'deny-persistent' && policy.key.identity.pluginId === build.id
        && policy.key.identity.source === this.input.dataSource
      ).map(policy =>
        normalizePersistedPermissionPolicyRecord({
          ...policy,
          key: { ...policy.key, identity: { ...policy.key.identity, source: build.identitySource } },
        })
      )
      const denialKeys = new Set(inheritedDenials.map(persistedPermissionRecordKey))
      const effectivePolicies = [
        ...policies.filter(policy => !denialKeys.has(persistedPermissionRecordKey(policy))),
        ...inheritedDenials,
      ]
      return {
        plugin: {
          id: build.id,
          // Bundle construction checks this owner-held entry exists. Only the
          // opaque source alias and leased browser graph are serialized.
          entry: build.entry,
          source: alias,
          navigationSourceKey: managerRouteSource(context.profileId, build.id, this.input.dataSource),
          enabled: true,
          config: structuredClone(this.input.config),
          manifest: build.manifest,
          ...(this.input.installed === undefined ? {} : {
            package: {
              version: build.version,
              digest: build.digest,
              moduleGeneration: candidate.generation,
              dependencies: this.input.installed.dependencies,
              ...(this.input.installed.canonicalSource === undefined ? {} : { canonicalSource: alias }),
            },
          }),
          // This is an opaque owner-issued locator; the actual source path remains in Node.
          development: { origin: 'local-dev', pluginId: build.id, sourcePath: alias, state: 'ready' },
          readme: '',
          readmes: {},
          documents: [],
          runtimeGraph: createStandaloneRuntimeGraph(graph, origin),
        } satisfies CordisXConfigPlugin,
        policies: identity.projectManagerPolicies(context, alias, build.id, effectivePolicies),
      }
    } catch (error) {
      this.close()
      throw error
    }
  }

  binding(context: ManagerRendererChannelContext) {
    const { owner, candidate } = this.input
    const identity = this.identity
    if (
      !this.isCurrent() || !owner.acceptsContext(context) || !identity || !this.bound || !this.alias
      || context.admitted !== true || context.signal !== this.bound.signal
      || context.rendererId !== this.bound.rendererId
    ) throw new Error('renderer-development-plugin-unavailable')
    const original = identity.resolve(context, this.alias, candidate.build.id)
    if (original.source !== candidate.build.identitySource || original.digest !== candidate.build.digest) {
      throw new Error('renderer-development-plugin-unavailable')
    }
    return {
      identity,
      alias: this.alias,
      original,
      owner,
      candidate,
      lease: this.input.lease,
      dataSource: this.input.dataSource,
    }
  }

  close(): void {
    this.closed = true
    this.identity?.close()
    this.bound = undefined
    this.alias = undefined
    this.input.owner.releaseRendererLease(this.input.candidate, this.input.lease)
  }
}
