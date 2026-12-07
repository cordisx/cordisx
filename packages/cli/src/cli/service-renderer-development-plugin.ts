import path from 'node:path'
import type { CordisXPersistedPermissionPolicyRecord } from '../permission-persistence.js'
import type { CordisXConfigPlugin } from '../launcher/config.js'
import type { WebDevelopmentCandidate, WebDevelopmentGeneration } from '../launcher/web-development-generation.js'
import type { PluginGenerationGraphLease } from '../launcher/plugin-generation-artifact-server.js'
import { createStandaloneRuntimeGraph } from '../launcher/standalone-runtime-graph.js'
import type { ManagerRendererGraph } from '../independent-manager/graph-stage-loader.js'
import type { ManagerRendererChannelContext } from './manager-renderer-sessions.js'
import { ServiceRendererIdentityProjection } from './service-renderer-identity.js'
import { managerRouteSource } from './manager-route-source.js'
import { attachmentEqual } from '../launcher/renderer-lifecycle-peer.js'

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
      readonly config: unknown
      readonly current: () => boolean
    },
  ) {}

  isCurrent(): boolean {
    return !this.closed && this.input.current()
      && this.input.owner.isRendererLease(this.input.candidate, this.input.lease)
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
      return {
        plugin: {
          id: build.id,
          entry: path.join('/', '__cordisx_web_development__', build.id),
          source: alias,
          navigationSourceKey: managerRouteSource(context.profileId, build.id, build.identitySource),
          enabled: true,
          config: structuredClone(this.input.config),
          manifest: build.manifest,
          // This is an opaque owner-issued locator; the actual source path remains in Node.
          development: { origin: 'local-dev', pluginId: build.id, sourcePath: alias, state: 'ready' },
          readme: '',
          readmes: {},
          documents: [],
          runtimeGraph: createStandaloneRuntimeGraph(graph, origin),
        } satisfies CordisXConfigPlugin,
        policies: identity.projectManagerPolicies(context, alias, build.id, policies),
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
    return { identity, alias: this.alias, original, owner, candidate, lease: this.input.lease }
  }

  close(): void {
    this.closed = true
    this.identity?.close()
    this.bound = undefined
    this.alias = undefined
    this.input.owner.releaseRendererLease(this.input.candidate, this.input.lease)
  }
}
