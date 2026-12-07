import { randomBytes } from 'node:crypto'
import { type FSWatcher, watch } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { buildLocalDevelopmentPlugin, type LocalDevelopmentBuild } from './development.js'
import type { PluginGenerationArtifactServer, PluginGenerationGraphLease } from './plugin-generation-artifact-server.js'

function freezeValue<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeValue(child)
    Object.freeze(value)
  }
  return value
}

/** A private, owner-created candidate. Neither this object nor its source path is a browser credential. */
export interface WebDevelopmentCandidate {
  readonly build: LocalDevelopmentBuild
  readonly lease: PluginGenerationGraphLease
  readonly generation: string
  /** Owner-private on-disk immutable graph; never projected to a browser. */
  readonly artifactDirectory: string
}

/**
 * Prepare immutable Web graphs from the one source selected by the local launcher.
 * Publication is explicit: an unsuccessful renderer transaction retains the old
 * generation, while a successful replacement retires its graph lease.
 */
export class WebDevelopmentGeneration {
  private active: WebDevelopmentCandidate | undefined
  private pending: WebDevelopmentCandidate | undefined
  private preparing = false
  private closed = false
  private readonly watchers = new Map<
    WebDevelopmentCandidate,
    { readonly close: () => void; readonly stale: () => boolean }
  >()
  private readonly publishWatchers = new Map<WebDevelopmentCandidate, () => void>()
  private readonly rendererLeases = new Map<WebDevelopmentCandidate, Set<PluginGenerationGraphLease>>()

  constructor(
    private readonly input: {
      readonly pluginId: string
      readonly entry: string
      readonly profileId: string
      readonly ownerGeneration: string
      /** A private, owner-created directory dedicated to this launcher session. */
      readonly graphRoot: string
      readonly server: PluginGenerationArtifactServer
      readonly isOwnerCurrent: () => boolean
      readonly onSourceChanged?: () => void
    },
  ) {
    if (
      !path.isAbsolute(input.entry) || !path.isAbsolute(input.graphRoot) || !input.profileId || !input.ownerGeneration
    ) {
      throw new Error('web-development-path-invalid')
    }
  }

  private current(): boolean {
    return !this.closed && this.input.isOwnerCurrent()
  }

  async prepare(): Promise<WebDevelopmentCandidate> {
    if (!this.current() || this.preparing || this.pending) throw new Error('web-development-unavailable')
    this.preparing = true
    let closeUnownedWatchers: (() => void) | undefined
    let unownedLease: PluginGenerationGraphLease | undefined
    try {
      // Reject a build that changed while its graph was assembled. Rebuilding
      // also covers changes to dependencies discovered during the first build.
      const first = await buildLocalDevelopmentPlugin(this.input.entry, { browserGraphOnly: true, sourcemap: false })
      const build = await buildLocalDevelopmentPlugin(this.input.entry, { browserGraphOnly: true, sourcemap: false })
      if (
        !this.current() || first.digest !== build.digest || build.id !== this.input.pluginId
        || build.entry !== path.resolve(this.input.entry) || !build.manifest || build.manifest.id !== build.id
        || !build.browserArtifact || build.entityTemplates.length || (build.documents?.length ?? 0)
        || ('services' in build.manifest && build.manifest.services.length !== 0)
      ) throw new Error('web-development-build-invalid')
      const watchers: FSWatcher[] = []
      closeUnownedWatchers = () => {
        for (const watcher of watchers) watcher.close()
      }
      let changed = false
      let published = false
      const onChange = () => {
        if (changed) return
        changed = true
        if (published && this.current()) {
          try {
            this.input.onSourceChanged?.()
          } catch { /* the owner retains the last published generation */ }
        }
      }
      try {
        for (const file of build.watchFiles) {
          const observer = watch(file, { persistent: false }, onChange)
          observer.on('error', onChange)
          watchers.push(observer)
        }
        const verified = await buildLocalDevelopmentPlugin(this.input.entry, {
          browserGraphOnly: true,
          sourcemap: false,
        })
        if (changed || !this.current() || verified.digest !== build.digest) {
          throw new Error('web-development-build-invalid')
        }
      } catch (error) {
        for (const watcher of watchers) watcher.close()
        throw error
      }
      const generation = `web-dev-${randomBytes(24).toString('hex')}`
      const root = path.join(this.input.graphRoot, generation)
      await mkdir(root, { mode: 0o700 })
      for (const [file, contents] of build.browserArtifact.files) {
        if (!file.startsWith('./') || file.split('/').some(part => part === '..' || part === '')) {
          throw new Error('web-development-graph-invalid')
        }
        const target = path.join(root, file.slice(2))
        await mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
        await writeFile(target, contents, { mode: 0o600, flag: 'wx' })
      }
      if (!this.current()) throw new Error('web-development-unavailable')
      let lease: PluginGenerationGraphLease
      try {
        lease = await this.input.server.lease(
          {
            packageIdentity: { pluginId: build.id, version: build.version, integrity: build.digest },
            artifactDirectory: root,
            runtimeEntry: build.browserArtifact.manifest.entry,
          },
          generation,
          build.browserArtifact.manifest,
        )
      } catch (error) {
        for (const watcher of watchers) watcher.close()
        throw error
      }
      unownedLease = lease
      if (!this.current()) {
        lease.retire()
        for (const watcher of watchers) watcher.close()
        throw new Error('web-development-unavailable')
      }
      const immutableBuild = Object.freeze({ ...build, manifest: freezeValue(structuredClone(build.manifest)) })
      const candidate = Object.freeze({ build: immutableBuild, lease, generation, artifactDirectory: root })
      this.watchers.set(candidate, {
        close: () => {
          for (const watcher of watchers) watcher.close()
        },
        stale: () => changed,
      })
      closeUnownedWatchers = undefined
      unownedLease = undefined
      // A source change during staging invalidates this candidate before publication.
      if (changed) {
        this.watchers.get(candidate)?.close()
        this.watchers.delete(candidate)
        lease.retire()
        throw new Error('web-development-build-invalid')
      }
      this.pending = candidate
      // The callback must not run for a candidate that is only staged.
      this.publishWatchers.set(candidate, () => {
        published = true
      })
      return candidate
    } finally {
      closeUnownedWatchers?.()
      unownedLease?.retire()
      this.preparing = false
    }
  }

  publish(candidate: WebDevelopmentCandidate): void {
    if (
      !this.current() || this.pending !== candidate || this.watchers.get(candidate)?.stale() !== false
      || !this.input.server.isActiveLease(candidate.lease)
    ) {
      throw new Error('web-development-unavailable')
    }
    const previous = this.active
    this.active = candidate
    this.pending = undefined
    this.publishWatchers.get(candidate)?.()
    this.publishWatchers.delete(candidate)
    if (previous) {
      this.watchers.get(previous)?.close()
      this.watchers.delete(previous)
      for (const lease of this.rendererLeases.get(previous) ?? []) lease.retire()
      this.rendererLeases.delete(previous)
    }
    previous?.lease.retire()
  }

  discard(candidate: WebDevelopmentCandidate): void {
    if (this.pending !== candidate) throw new Error('web-development-unavailable')
    this.pending = undefined
    this.publishWatchers.delete(candidate)
    this.watchers.get(candidate)?.close()
    this.watchers.delete(candidate)
    candidate.lease.retire()
  }

  isCurrent(candidate: WebDevelopmentCandidate): boolean {
    return this.current() && this.active === candidate && this.input.server.isActiveLease(candidate.lease)
  }

  /** A renderer receives its own revocable lease, never the owner's original lease. */
  async leaseFor(candidate: WebDevelopmentCandidate): Promise<PluginGenerationGraphLease> {
    if (!this.isCurrent(candidate) || !candidate.build.browserArtifact) throw new Error('web-development-unavailable')
    const lease = await this.input.server.lease(
      {
        packageIdentity: {
          pluginId: candidate.build.id,
          version: candidate.build.version,
          integrity: candidate.build.digest,
        },
        artifactDirectory: candidate.artifactDirectory,
        runtimeEntry: candidate.build.browserArtifact.manifest.entry,
      },
      candidate.generation,
      candidate.build.browserArtifact.manifest,
    )
    if (!this.isCurrent(candidate)) {
      lease.retire()
      throw new Error('web-development-unavailable')
    }
    let leases = this.rendererLeases.get(candidate)
    if (!leases) this.rendererLeases.set(candidate, leases = new Set())
    leases.add(lease)
    return lease
  }

  isRendererLease(candidate: WebDevelopmentCandidate, lease: PluginGenerationGraphLease): boolean {
    return this.isCurrent(candidate) && this.rendererLeases.get(candidate)?.has(lease) === true
      && this.input.server.isActiveLease(lease)
  }

  releaseRendererLease(candidate: WebDevelopmentCandidate, lease: PluginGenerationGraphLease): void {
    this.rendererLeases.get(candidate)?.delete(lease)
    lease.retire()
  }

  acceptsContext(
    context: { readonly profileId: string; readonly ownerGeneration: string; readonly signal: AbortSignal },
  ): boolean {
    return this.current() && !context.signal.aborted && context.profileId === this.input.profileId
      && context.ownerGeneration === this.input.ownerGeneration
  }

  close(): void {
    this.closed = true
    for (const item of this.watchers.values()) item.close()
    this.watchers.clear()
    this.publishWatchers.clear()
    for (const leases of this.rendererLeases.values()) for (const lease of leases) lease.retire()
    this.rendererLeases.clear()
    this.pending?.lease.retire()
    this.active?.lease.retire()
    this.pending = undefined
    this.active = undefined
  }
}
