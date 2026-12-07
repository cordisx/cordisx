import { randomBytes } from 'node:crypto'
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
      const lease = await this.input.server.lease(
        {
          packageIdentity: { pluginId: build.id, version: build.version, integrity: build.digest },
          artifactDirectory: root,
          runtimeEntry: build.browserArtifact.manifest.entry,
        },
        generation,
        build.browserArtifact.manifest,
      )
      if (!this.current()) {
        lease.retire()
        throw new Error('web-development-unavailable')
      }
      const immutableBuild = Object.freeze({ ...build, manifest: freezeValue(structuredClone(build.manifest)) })
      const candidate = Object.freeze({ build: immutableBuild, lease, generation })
      this.pending = candidate
      return candidate
    } finally {
      this.preparing = false
    }
  }

  publish(candidate: WebDevelopmentCandidate): void {
    if (!this.current() || this.pending !== candidate || !this.input.server.isActiveLease(candidate.lease)) {
      throw new Error('web-development-unavailable')
    }
    const previous = this.active
    this.active = candidate
    this.pending = undefined
    previous?.lease.retire()
  }

  discard(candidate: WebDevelopmentCandidate): void {
    if (this.pending !== candidate) throw new Error('web-development-unavailable')
    this.pending = undefined
    candidate.lease.retire()
  }

  isCurrent(candidate: WebDevelopmentCandidate): boolean {
    return this.current() && this.active === candidate && this.input.server.isActiveLease(candidate.lease)
  }

  acceptsContext(
    context: { readonly profileId: string; readonly ownerGeneration: string; readonly signal: AbortSignal },
  ): boolean {
    return this.current() && !context.signal.aborted && context.profileId === this.input.profileId
      && context.ownerGeneration === this.input.ownerGeneration
  }

  close(): void {
    this.closed = true
    this.pending?.lease.retire()
    this.active?.lease.retire()
    this.pending = undefined
    this.active = undefined
  }
}
