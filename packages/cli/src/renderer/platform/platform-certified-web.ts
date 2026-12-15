import type { CertifiedWebSnapshot } from '../../certified-web-snapshot.js'
import { certifiedArtifactKey, platformIdentityKey } from './platform-manifest.js'
import type { CordisXPluginIdentity } from '../../contracts.js'
import { PlatformAgentRuntimeBroker } from './platform-agent-runtime.js'
import type { Registration } from './platform-permission-types.js'

/** Called only by the runtime closure after owner signature and session verification. */
export abstract class PlatformCertifiedWebBroker extends PlatformAgentRuntimeBroker {
  protected domPointKey(identity: CordisXPluginIdentity, pointId: string, moduleGeneration?: string): string {
    return `${this.domGenerationPrefix(identity, moduleGeneration)}${pointId}`
  }
  protected domGenerationPrefix(identity: CordisXPluginIdentity, moduleGeneration?: string): string {
    return `${platformIdentityKey(identity)}\u0000${moduleGeneration ?? 'host'}\u0000`
  }
  protected domPendingReviewKey(identity: CordisXPluginIdentity, moduleGeneration?: string): string {
    return `${platformIdentityKey(identity)}\u0000${moduleGeneration ?? 'host'}`
  }
  protected domAuditPrefix(identityKey: string, moduleGeneration?: string): string {
    return `${identityKey}\u0000ui.extension-points.render\u0000${moduleGeneration ?? 'host'}\u0000`
  }
  protected domAuditKey(identityKey: string, pointId: string, moduleGeneration?: string): string {
    return `${this.domAuditPrefix(identityKey, moduleGeneration)}${pointId}`
  }
  private certifiedWebSequence = 0
  private certifiedWebRefresh?: () => Promise<boolean>
  protected abstract clearCertifiedDomLeases(registration: Registration): void
  protected abstract clearCertifiedHostDomLeases(registration: Registration): void

  bindCertifiedWebRefresh(refresh: () => Promise<boolean>): void {
    if (this.certifiedWebRefresh !== undefined) throw new Error('certified-web-refresh-already-bound')
    this.certifiedWebRefresh = refresh
  }

  protected needsCertifiedWebRefresh(registration: Registration): boolean {
    return !this.certifiedProjectionAvailable && this.certifiedWebRefresh !== undefined
      && registration.artifact !== undefined && !this.certifiedWebAvailable
      && this.activeWebCertification(registration) === undefined
  }

  /** Wait for initial or post-expiry Web certification refresh before falling back to a runtime prompt. */
  protected async ensureCertifiedWebFresh(registration: Registration): Promise<void> {
    if (!this.needsCertifiedWebRefresh(registration)) return
    try {
      await this.certifiedWebRefresh!()
    } catch { /* Fail closed to ordinary policy evaluation when owner refresh is unavailable. */ }
  }

  replaceCertifiedWebSnapshot(snapshot: CertifiedWebSnapshot): void {
    if (snapshot.sequence <= this.certifiedWebSequence) throw new Error('certified-web-snapshot-stale')
    const previous = new Map(this.certifiedWebReferences)
    this.certifiedWebReferences.clear()
    for (const { alias, reference } of snapshot.artifacts) {
      this.certifiedWebReferences.set(
        certifiedArtifactKey({ source: alias, pluginId: reference.pluginId }, reference),
        reference,
      )
    }
    this.certifiedWebAvailable = true
    this.certifiedWebSequence = snapshot.sequence
    this.fenceChangedWebReferences(previous)
  }

  clearCertifiedWebSnapshot(): void {
    if (!this.certifiedWebAvailable) return
    const previous = new Map(this.certifiedWebReferences)
    this.certifiedWebAvailable = false
    this.certifiedWebReferences.clear()
    this.fenceChangedWebReferences(previous)
  }

  /** Reset monotonic snapshot sequence when standalone transport binds a new renderer session. */
  resetCertifiedWebSession(): void {
    this.certifiedWebSequence = 0
  }

  private fenceChangedWebReferences(previous: ReadonlyMap<string, unknown>): void {
    this.batchChanges(() => {
      for (const registration of this.registrations.values()) {
        if (!registration.artifact) continue
        const key = certifiedArtifactKey(
          { source: registration.identity.source, pluginId: registration.identity.id },
          registration.artifact,
        )
        if (JSON.stringify(previous.get(key)) === JSON.stringify(this.certifiedWebReferences.get(key))) continue
        if (this.certifiedWebReferences.has(key)) {
          this.pendingDomReviews.delete(
            this.domPendingReviewKey(registration.identity, registration.generation.moduleGeneration),
          )
        }
        this.clearCertifiedDomLeases(registration)
        this.clearCertifiedHostDomLeases(registration)
        this.retireCertifiedAgentRuntimeLeases(registration)
      }
      this.changed()
    })
  }
}
