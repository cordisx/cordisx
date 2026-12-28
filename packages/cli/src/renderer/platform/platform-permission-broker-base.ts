import type { CordisXPluginManifestV11 } from '../../usage-permissions.js'
import type { HostCertifiedArtifactReferenceV1 } from '../../certified-policy-v8.js'
import { channelExactCapabilities, type CordisXPluginManifestV16 } from '../../channel-exact-request-permissions.js'
import type { CordisXPluginManifestV17 } from '../../plugin-manifest-contributions-v17.js'
import type { CordisXPluginManifestV12, CordisXPluginManifestV13 } from '../../runtime-exact-request-permissions.js'
import { runtimeExactCapabilities } from '../../runtime-exact-request-permissions.js'
import type { CordisXPluginManifestV10 } from '../../extension-point-interaction-permissions.js'
import { CORDISX_PLATFORM_CAPABILITIES } from '../../contracts.js'
import type {
  CordisXCapabilityDeclaration,
  CordisXCapabilityScope,
  CordisXPlatformCapability,
  CordisXPluginIdentity,
  CordisXPluginManifestV1,
} from '../../contracts.js'
import type {
  GenerationVisibilityCoordinator,
  PluginGenerationEffectIdentity,
  PluginGenerationView,
} from '../generation-visibility.js'
import type { PluginConsolePermissionObserver } from '../plugin-console.js'
import type {
  CordisXCertifiedPermissionProjectionV1,
  CordisXPermissionAuthorizationPlanV2,
  CordisXPermissionAuthorizationPlanV3,
  CordisXPermissionAuthorizationPlanV4,
  CordisXPermissionCapabilityV2,
  CordisXPermissionCapabilityV4,
  CordisXPermissionPolicyRecordV2,
  CordisXPermissionPolicyRecordV3,
  CordisXPermissionPolicyRecordV4,
  CordisXPluginManifestV4,
  CordisXPluginManifestV5,
  CordisXPluginManifestV6,
  CordisXPluginManifestV7,
  CordisXPluginManifestV8,
  CordisXPluginManifestV9,
} from '../../permission-contracts.js'
import { CapabilityRiskCatalog } from '../../capability-risk-catalog.js'
import type { RuntimeServiceCapabilityOwner } from '../../service-capability-ownership.js'
import { ServiceCapabilityOwnership } from './service-capability-ownership.js'
import { normalizePermissionPolicyRecordV2, PermissionOnceGrantLedger } from '../../permission-model-v2.js'
import {
  normalizeCertifiedPermissionProjectionV1,
  normalizePermissionPolicyRecordV4,
} from '../../permission-model-v4.js'
import { normalizePermissionPolicyRecordV3 } from '../../permission-model-v3.js'
import {
  isPermissionPolicyRecordV2,
  isPermissionPolicyRecordV4,
  persistedPermissionRecordKey,
} from '../../permission-persistence.js'
import type { CordisXPersistedPermissionPolicyRecord } from '../../permission-persistence.js'
import { type AgentCreatePolicy, normalizeAgentCreatePolicy } from '../../agent-create-policy.js'

import { certifiedArtifactKey, object, platformIdentityKey } from './platform-manifest.js'
import {
  PermissionAuthorizationPromptV2,
  PermissionPolicyStore,
  PermissionPrompt,
  RequestedScope,
} from './platform-permission-store.js'
import {
  AgentRuntimeConnection,
  AgentRuntimeLeaseRecord,
  AgentRuntimePermissionFence,
  AgentRuntimeRouteScope,
  AuditRecord,
  DomPermissionAccessDecision,
  DomPermissionLease,
  HostDomPermissionLease,
  isoNow,
  manifestDeclarationsV2,
  manifestHostDomDeclarationsV4,
  PermissionArtifactBindingV3,
  Registration,
  RegistrationArtifactBinding,
  requestedSnapshot,
  scopeAllows,
} from './platform-permission-types.js'

const GUEST_SHARE_PLUGIN_IDS: ReadonlySet<string> = new Set(['conversations'])
const GUEST_SHARE_EXTENSION_POINTS: ReadonlySet<string> = new Set([
  'manager.content',
  'manager.settings.navigation-items',
])

/** A process-local, monotonic fence; it does not replace the profile owner barrier. */
class PermissionPolicyRevisionMap extends Map<string, CordisXPersistedPermissionPolicyRecord> {
  #revision = 0n

  get revision(): bigint {
    return this.#revision
  }

  invalidate(): void {
    this.#revision++
  }

  override set(key: string, value: CordisXPersistedPermissionPolicyRecord): this {
    super.set(key, value)
    this.invalidate()
    return this
  }

  override delete(key: string): boolean {
    const deleted = super.delete(key)
    if (deleted) this.invalidate()
    return deleted
  }

  override clear(): void {
    if (this.size > 0) {
      super.clear()
      this.invalidate()
    }
  }
}

export abstract class PlatformPermissionBrokerBase {
  private readonly serviceOwnership: ServiceCapabilityOwnership
  protected readonly registrations = new Map<string, Registration>()

  /** Launcher-fed, renderer-ephemeral exact projections; never a feed/root/store authority. */
  protected readonly certifiedProjections = new Map<string, CordisXCertifiedPermissionProjectionV1>()

  protected certifiedProjectionRevision = -1

  protected certifiedProjectionDigest = ''

  protected certifiedProjectionAvailable = false

  /** Signed Web projection is populated only by the owner-bound runtime closure. */
  protected readonly certifiedWebReferences = new Map<string, HostCertifiedArtifactReferenceV1>()
  protected certifiedWebAvailable = false

  protected activeWebCertification(registration: Registration): HostCertifiedArtifactReferenceV1 | undefined {
    if (!this.certifiedWebAvailable || !registration.artifact) return undefined
    const reference = this.certifiedWebReferences.get(certifiedArtifactKey(
      { source: registration.identity.source, pluginId: registration.identity.id },
      registration.artifact,
    ))
    return reference && Date.parse(reference.expiresAt) > this.now().getTime() ? reference : undefined
  }

  /** One profile ledger index for both the retiring v1 records and authoritative v2 records. */
  protected readonly policyRecords = new PermissionPolicyRevisionMap()

  protected readonly audit = new Map<string, AuditRecord>()

  protected readonly onceV2 = new PermissionOnceGrantLedger()

  protected readonly domLeases = new Map<string, DomPermissionLease>()

  protected readonly domRequests = new Map<string, Promise<DomPermissionAccessDecision>>()

  protected readonly domPromptPlans = new Map<string, CordisXPermissionAuthorizationPlanV3>()

  protected readonly domPoints = new Map<
    string,
    Readonly<{ identity: CordisXPluginIdentity; pointId: string; moduleGeneration?: string }>
  >()

  protected readonly domCertificationTimers = new Map<string, ReturnType<typeof setTimeout>>()

  protected readonly hostDomLeases = new Map<string, HostDomPermissionLease>()

  protected readonly hostDomPromptPlans = new Map<
    string,
    Readonly<{
      plan: CordisXPermissionAuthorizationPlanV4
      cancel: () => void
    }>
  >()

  protected readonly hostDomPolicyRevisions = new Map<string, number>()

  protected hostDomOperationSequence = 0

  protected readonly pendingDomReviews = new Map<
    string,
    Readonly<{
      identity: CordisXPluginIdentity
      pointId: string
      moduleGeneration?: string
      view?: PluginGenerationView
    }>
  >()

  protected readonly catalog = new CapabilityRiskCatalog()

  protected readonly listeners = new Set<() => void>()

  protected readonly agentRuntimeRoutes = new Map<string, AgentRuntimeRouteScope>()

  protected readonly playgroundScenarioAgentRuntimeRoutes = new Map<
    string,
    Readonly<{
      route: AgentRuntimeRouteScope
      baseRouteInstanceId: string
    }>
  >()

  protected readonly agentRuntimeLeases = new Map<string, AgentRuntimeLeaseRecord>()

  protected readonly pendingAgentRuntimePrompts = new Set<
    Readonly<{
      identity: CordisXPluginIdentity
      registrationToken: object
      abort: AbortController
    }>
  >()

  protected readonly agentRuntimeFenceListeners = new Set<(fence: AgentRuntimePermissionFence) => void>()

  protected readonly developmentAgentRuntimeSeeds = new WeakSet<object>()

  protected readonly playgroundScenarioAgentRuntimeRouteAuthorities = new WeakSet<object>()

  protected agentRuntimeConnection: AgentRuntimeConnection | undefined

  protected readonly migrationTasks: Promise<void>[] = []

  protected domPolicyCommitTail: Promise<void> = Promise.resolve()

  protected runtimePolicyCommitTail: Promise<void> = Promise.resolve()

  protected hostDomPolicyCommitTail: Promise<void> = Promise.resolve()

  private pendingHostDomPolicyCommit: {
    readonly records: readonly CordisXPermissionPolicyRecordV4[]
    readonly publish: () => void
    readonly assertPublish: () => void
    adopted: boolean
    adopting: boolean
    failed: boolean
    onUnknown?: () => void
  } | undefined

  private pendingAgentCreatePolicyCommit: {
    readonly records: readonly AgentCreatePolicy[]
    readonly publish: () => void
    readonly assertPublish: () => void
    adopted: boolean
    adopting: boolean
    failed: boolean
    onUnknown?: () => void
  } | undefined

  private pendingRuntimePolicyCommit: {
    readonly records: readonly CordisXPermissionPolicyRecordV2[]
    readonly publish: () => void
    readonly assertPublish: () => void
    adopted: boolean
    adopting: boolean
    failed: boolean
    onUnknown?: () => void
  } | undefined

  private pendingDomPolicyCommit: {
    readonly records: readonly CordisXPermissionPolicyRecordV3[]
    readonly publish: () => void
    readonly assertPublish: () => void
    adopted: boolean
    adopting: boolean
    failed: boolean
    onUnknown?: () => void
  } | undefined

  protected changeBatchDepth = 0

  protected changePending = false

  constructor(
    protected readonly store: PermissionPolicyStore,
    protected readonly prompt: PermissionPrompt,
    protected readonly now: () => Date = () => new Date(),
    protected readonly promptTimeoutMs = 30_000,
    protected readonly profileId = 'default',
    protected readonly generation = 'runtime',
    protected readonly visibility?: GenerationVisibilityCoordinator,
    protected readonly consoleObserver?: PluginConsolePermissionObserver,
    protected readonly promptV2?: PermissionAuthorizationPromptV2,
    serviceOwners: readonly RuntimeServiceCapabilityOwner[] = [],
  ) {
    this.serviceOwnership = new ServiceCapabilityOwnership(serviceOwners, generation)
    for (const record of store.read()) {
      if (record.key.profileId === profileId) this.policyRecords.set(persistedPermissionRecordKey(record), record)
    }
    for (const record of store.readV2?.() ?? []) {
      if (record.key.profileId === profileId) this.policyRecords.set(persistedPermissionRecordKey(record), record)
    }
    for (const record of store.readV3?.() ?? []) {
      if (record.key.profileId === profileId) this.policyRecords.set(persistedPermissionRecordKey(record), record)
    }
    for (const record of store.readV4?.() ?? []) {
      if (record.key.profileId === profileId) this.policyRecords.set(persistedPermissionRecordKey(record), record)
    }
    for (const record of store.readV6?.() ?? []) {
      if (record.key.profileId === profileId) this.policyRecords.set(persistedPermissionRecordKey(record), record)
    }
    visibility?.connect({ notify: () => this.changed() })
  }

  register(
    identity: CordisXPluginIdentity,
    manifest:
      | CordisXPluginManifestV1
      | CordisXPluginManifestV4
      | CordisXPluginManifestV5
      | CordisXPluginManifestV6
      | CordisXPluginManifestV7
      | CordisXPluginManifestV8
      | CordisXPluginManifestV9
      | CordisXPluginManifestV10
      | CordisXPluginManifestV11
      | CordisXPluginManifestV12
      | CordisXPluginManifestV13
      | CordisXPluginManifestV16
      | CordisXPluginManifestV17,
    generation: PluginGenerationEffectIdentity = Object.freeze({ pluginId: identity.id }),
    candidateView?: PluginGenerationView,
    artifact?: PermissionArtifactBindingV3,
    development = false,
  ): () => void {
    const key = `${platformIdentityKey(identity)}\u0000${generation.moduleGeneration ?? 'host'}`
    const declarations = new Map<CordisXPlatformCapability, CordisXCapabilityDeclaration>(
      manifest.schemaVersion === 4 || manifest.schemaVersion === 5 || manifest.schemaVersion === 6
        || manifest.schemaVersion === 7 || manifest.schemaVersion === 8 || manifest.schemaVersion === 9
        || (manifest.schemaVersion === 10 || manifest.schemaVersion === 11 || manifest.schemaVersion === 12
          || manifest.schemaVersion === 13 || manifest.schemaVersion === 16 || manifest.schemaVersion === 17)
        ? manifest.capabilities.flatMap(item => (
          (CORDISX_PLATFORM_CAPABILITIES as readonly string[]).includes(item.name)
            && !('runtime' in item.scope)
            ? [
              [item.name as CordisXPlatformCapability, {
                name: item.name as CordisXPlatformCapability,
                required: item.required,
                reason: ('rationale' in item ? item.rationale?.description : undefined) ?? {
                  namespace: 'permission',
                  key: `permission.${item.name}.legacy-reason`,
                  fallback:
                    this.catalog.get(item.name as CordisXPermissionCapabilityV4).presentation.description.fallback,
                },
                scope: item.scope as CordisXCapabilityScope,
              } as CordisXCapabilityDeclaration] as const,
            ]
            : []
        ))
        : manifest.capabilities.map(item => [item.name, item] as const),
    )
    const declarationsV2 = new Map(manifestDeclarationsV2(manifest).map(item => [item.name, item]))
    const declarationsV4 = new Map(
      manifestHostDomDeclarationsV4(manifest).map(item => [
        item.name as 'ui.host-dom.read' | 'ui.host-dom.modify',
        item,
      ]),
    )
    if (
      artifact !== undefined
      && (!/^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.test(
        artifact.version,
      )
        || !/^sha256:[a-f0-9]{64}$/u.test(artifact.integrity))
    ) throw new Error(`plugin ${identity.id} permission artifact identity is invalid`)
    const projectedCertification = artifact === undefined
      ? undefined
      : this.certifiedProjections.get(certifiedArtifactKey(
        { source: identity.source, pluginId: identity.id },
        artifact,
      ))
    const certification = artifact === undefined
      ? undefined
      : normalizeCertifiedPermissionProjectionV1(
        projectedCertification,
        { source: identity.source, pluginId: identity.id },
        artifact,
        this.now(),
      )
    const normalizedArtifact: RegistrationArtifactBinding | undefined = artifact === undefined
      ? undefined
      : Object.freeze({
        version: artifact.version,
        integrity: artifact.integrity,
        ...(certification === undefined ? {} : { certification }),
      })
    const registrationToken = Object.freeze({})
    const registration: Registration = {
      token: registrationToken,
      development: development && generation.moduleGeneration !== undefined,
      identity: Object.freeze({ ...identity }),
      serviceCapabilities: this.serviceOwnership.bind(
        identity,
        generation,
        'services' in manifest ? manifest : {},
        registrationToken,
      ),
      manifest,
      declarations,
      declarationsV2,
      declarationsV4,
      channelExactCapabilities: manifest.schemaVersion === 16 || manifest.schemaVersion === 17
        ? channelExactCapabilities(manifest)
        : new Set(),
      runtimeExactCapabilities: manifest.schemaVersion === 13 || manifest.schemaVersion === 16
          || manifest.schemaVersion === 17
        ? runtimeExactCapabilities(manifest)
        : new Set(),
      generation,
      ...(candidateView === undefined ? {} : { candidateView }),
      ...(normalizedArtifact === undefined ? {} : { artifact: normalizedArtifact }),
    }
    if (this.registrations.has(key) && this.visibility !== undefined) {
      throw new Error(`plugin ${identity.id} permission generation is already registered`)
    }
    this.registrations.set(key, registration)
    this.scheduleDomCertificationExpiry(key, registration)
    this.migrateLegacy(registration)
    this.migratePolicyRecordsV1(registration)
    if (this.visibility?.visible(generation) !== false) this.changed()
    return () => {
      if (this.registrations.get(key)?.token !== registration.token) return
      this.fenceAgentRuntime(identity, 'plugin-generation-replaced', registration.token)
      this.retireAdditionalPermissions(registration)
      this.registrations.delete(key)
      this.clearDomCertificationTimer(key)
      const identityKey = platformIdentityKey(identity)
      this.onceV2.clearGeneration(this.generation, generation.moduleGeneration)
      this.clearDomGeneration(generation.moduleGeneration, identity)
      this.clearHostDomGeneration(generation.moduleGeneration, identity)
      if (![...this.registrations.values()].some(item => platformIdentityKey(item.identity) === identityKey)) {
        for (const auditKey of [...this.audit.keys()]) {
          if (auditKey.startsWith(`${identityKey}\u0000`)) this.audit.delete(auditKey)
        }
      }
      if (this.visibility?.visible(generation) !== false) this.changed()
    }
  }

  protected retireAdditionalPermissions(_registration: Registration): void {}

  protected registration(identity: CordisXPluginIdentity, view?: PluginGenerationView): Registration | undefined {
    return [...this.registrations.values()].find(item =>
      platformIdentityKey(item.identity) === platformIdentityKey(identity)
      && (this.visibility?.visible(item.generation, view) ?? true)
    )
  }

  isLocalDevelopment(identity: CordisXPluginIdentity, moduleGeneration: string, view?: PluginGenerationView): boolean {
    const current = this.registration(identity, view)
    return current?.development === true && current.generation.moduleGeneration === moduleGeneration
      && this.isRegistered(current)
  }

  /** Shared default for every permission family, after its normal scope validation. */
  protected developmentPermission(registration: Registration, capability: string): boolean {
    return registration.development && this.isRegistered(registration)
      && registration.manifest.capabilities.some(item => item.name === capability)
  }

  /** A separate internal service path, not an implicit grant for delegated APIs. */
  serviceOwner(
    identity: CordisXPluginIdentity,
    moduleGeneration: string,
    capability: CordisXPermissionCapabilityV2,
    view?: PluginGenerationView,
  ) {
    const registration = this.registration(identity, view)
    if (
      !registration || !this.isRegistered(registration)
      || registration.generation.moduleGeneration !== moduleGeneration
    ) return undefined
    return registration.serviceCapabilities.get(capability)
  }

  authorizeServiceOwner(
    identity: CordisXPluginIdentity,
    owner: NonNullable<ReturnType<PlatformPermissionBrokerBase['serviceOwner']>>,
    capability: CordisXPermissionCapabilityV2,
    requested: RequestedScope,
    view?: PluginGenerationView,
  ): boolean {
    const current = this.serviceOwner(identity, owner.moduleGeneration, capability, view)
    if (
      !current || current.registrationToken !== owner.registrationToken
      || current.runtimeGeneration !== owner.runtimeGeneration || current.moduleGeneration !== owner.moduleGeneration
      || current.source !== owner.source || current.pluginId !== owner.pluginId
      || current.serviceId !== owner.serviceId || current.serviceKind !== owner.serviceKind
      || current.serviceGeneration !== owner.serviceGeneration || !scopeAllows(current.scope, requested)
    ) return false
    // There is no user permission to grant for invoking the provider's own service.
    const auditKey = this.auditKey(platformIdentityKey(identity), capability)
    const audit = this.audit.get(auditKey) ?? { denialCount: 0 }
    audit.lastUsedAt = isoNow(this.now)
    audit.lastRequested = requestedSnapshot(requested)
    audit.authorizationOrigin = 'service-owner'
    audit.authorizationReason = 'The active provider is invoking its own registered service.'
    this.audit.set(auditKey, audit)
    return true
  }

  protected developmentPoint(registration: Registration, pointId: string): boolean {
    return this.developmentPermission(registration, 'ui.extension-points.render')
      && registration.manifest.capabilities.some(item =>
        item.name === 'ui.extension-points.render' && 'extensionPoints' in item.scope
        && item.scope.extensionPoints?.includes(pointId)
      )
  }

  protected guestSharePoint(registration: Registration, pointId: string): boolean {
    const principal = (globalThis as {
      readonly __cordisxSessionPrincipalV1?: {
        readonly mode?: string
        readonly scope?: { readonly providerId?: string; readonly remoteSessionId?: string }
      }
    }).__cordisxSessionPrincipalV1
    return principal?.mode === 'guest-readonly'
      && typeof principal.scope?.providerId === 'string' && principal.scope.providerId.length > 0
      && typeof principal.scope?.remoteSessionId === 'string' && principal.scope.remoteSessionId.length > 0
      && GUEST_SHARE_PLUGIN_IDS.has(registration.identity.id)
      && GUEST_SHARE_EXTENSION_POINTS.has(pointId)
      && registration.manifest.capabilities.some(item =>
        item.name === 'ui.extension-points.render' && 'extensionPoints' in item.scope
        && item.scope.extensionPoints?.includes(pointId)
      )
  }

  protected implicitDomAccess(
    registration: Registration,
    pointId: string,
    policy: 'inherit' | 'allow' | 'deny',
  ): DomPermissionAccessDecision | undefined {
    if (policy === 'deny') return undefined
    if (this.developmentPoint(registration, pointId)) {
      return Object.freeze({
        authorized: true,
        state: 'allowed',
        reason: 'permission.local-development',
        policy: 'allow',
        authorizationOrigin: 'local-development',
      })
    }
    if (this.guestSharePoint(registration, pointId)) {
      return Object.freeze({
        authorized: true,
        state: 'allowed',
        reason: 'permission.guest-share',
        policy: 'allow',
      })
    }
    return undefined
  }

  protected isRegistered(registration: Registration): boolean {
    return [...this.registrations.values()].some(candidate => candidate.token === registration.token)
  }

  protected isAuthorizationCurrent(registration: Registration, revision: bigint): boolean {
    return this.isRegistered(registration) && this.policyRecords.revision === revision
  }

  runtimeExactRequest(
    identity: CordisXPluginIdentity,
    capability: CordisXPlatformCapability,
    view?: PluginGenerationView,
  ): boolean {
    return this.registration(identity, view)?.runtimeExactCapabilities.has(capability) === true
  }

  protected persistV2(records: readonly CordisXPermissionPolicyRecordV2[]): Promise<void> {
    if (this.store.writeV2 === undefined) return Promise.reject(new Error('permission v2 persistence is unavailable'))
    return Promise.resolve(this.store.writeV2(records))
  }

  protected persistV3(records: readonly CordisXPermissionPolicyRecordV3[]): Promise<void> {
    if (this.store.writeV3 === undefined) return Promise.reject(new Error('permission v3 persistence is unavailable'))
    return Promise.resolve(this.store.writeV3(records))
  }

  protected commitRuntimePolicyRecords(
    records: readonly CordisXPermissionPolicyRecordV2[],
    publish: () => void,
    assertCurrent: () => void = () => {},
  ): Promise<void> {
    const task = this.runtimePolicyCommitTail.then(async () => {
      assertCurrent()
      const pending = {
        records: records.map(record => normalizePermissionPolicyRecordV2(record)),
        publish,
        assertPublish: assertCurrent,
        adopted: false,
        adopting: false,
        failed: false,
      }
      this.pendingRuntimePolicyCommit = pending
      try {
        await this.persistV2(pending.records)
        if (pending.failed) throw new Error('Runtime permission adoption is uncertain')
        if (!pending.adopted) {
          assertCurrent()
          publish()
          this.changed()
        }
      } catch (error) {
        if (pending.adopted || pending.failed) {
          try {
            this.pendingRuntimePolicyCommit?.onUnknown?.()
          } catch { /* the write remains uncertain */ }
        }
        throw error
      } finally {
        if (this.pendingRuntimePolicyCommit === pending) this.pendingRuntimePolicyCommit = undefined
      }
    })
    this.runtimePolicyCommitTail = task.catch(() => undefined)
    return task
  }

  protected adoptPendingStandaloneRuntimePolicy(
    requestId: string,
    records: readonly CordisXPermissionPolicyRecordV2[],
    afterPublish: () => void,
    onUnknown: () => void,
  ): boolean {
    const pending = this.pendingRuntimePolicyCommit
    if (
      !pending || pending.adopted || pending.adopting || pending.failed
      || JSON.stringify(pending.records) !== JSON.stringify(records)
      || this.store.canAdoptStandaloneV2?.(requestId, records) !== true
    ) return false
    pending.adopting = true
    pending.onUnknown = onUnknown
    try {
      pending.assertPublish()
      pending.publish()
      afterPublish()
      if (this.store.markAdoptedStandaloneV2?.(requestId, records) !== true) {
        throw new Error('Runtime permission adoption is uncertain')
      }
      pending.adopted = true
      this.changed()
      return true
    } catch {
      pending.failed = true
      try {
        onUnknown()
      } catch { /* the write remains uncertain */ }
      return false
    } finally {
      pending.adopting = false
    }
  }

  protected commitHostDomPolicyRecords(
    records: readonly CordisXPermissionPolicyRecordV4[],
    publish: () => void,
    assertCurrent: () => void,
  ): Promise<void> {
    const task = this.hostDomPolicyCommitTail.then(async () => {
      assertCurrent()
      const pending = {
        records: records.map(record => normalizePermissionPolicyRecordV4(record)),
        publish,
        assertPublish: assertCurrent,
        adopted: false,
        adopting: false,
        failed: false,
      }
      this.pendingHostDomPolicyCommit = pending
      try {
        await this.persistV4(pending.records)
        if (pending.failed) throw new Error('Host UI permission adoption is uncertain')
        if (!pending.adopted) {
          assertCurrent()
          publish()
          this.changed()
        }
      } catch (error) {
        if (pending.adopted || pending.failed) {
          try {
            this.pendingHostDomPolicyCommit?.onUnknown?.()
          } catch { /* the write remains uncertain */ }
        }
        throw error
      } finally {
        if (this.pendingHostDomPolicyCommit === pending) this.pendingHostDomPolicyCommit = undefined
      }
    })
    this.hostDomPolicyCommitTail = task.catch(() => undefined)
    return task
  }

  /** Serialize future-Session policy handoffs with the other owner-backed policy writes. */
  protected commitAgentCreatePolicyRecords(
    records: readonly AgentCreatePolicy[],
    publish: () => void,
    assertCurrent: () => void,
  ): Promise<void> {
    const task = this.hostDomPolicyCommitTail.then(async () => {
      assertCurrent()
      const pending = {
        records: records.map(record => normalizeAgentCreatePolicy(record)),
        publish,
        assertPublish: assertCurrent,
        adopted: false,
        adopting: false,
        failed: false,
      }
      this.pendingAgentCreatePolicyCommit = pending
      try {
        if (!this.store.writeV6) throw new Error('Agent creation policy persistence is unavailable')
        await this.store.writeV6(pending.records)
        if (pending.failed) throw new Error('Agent creation policy adoption is uncertain')
        if (!pending.adopted) {
          assertCurrent()
          publish()
          this.changed()
        }
      } catch (error) {
        if (pending.adopted || pending.failed) {
          try {
            this.pendingAgentCreatePolicyCommit?.onUnknown?.()
          } catch { /* write remains uncertain */ }
        }
        throw error
      } finally {
        if (this.pendingAgentCreatePolicyCommit === pending) this.pendingAgentCreatePolicyCommit = undefined
      }
    })
    this.hostDomPolicyCommitTail = task.catch(() => undefined)
    return task
  }

  protected adoptPendingStandaloneAgentCreatePolicy(
    requestId: string,
    records: readonly AgentCreatePolicy[],
    onUnknown: () => void,
  ): boolean {
    const pending = this.pendingAgentCreatePolicyCommit
    if (
      !pending || pending.adopted || pending.adopting || pending.failed
      || JSON.stringify(pending.records) !== JSON.stringify(records)
      || this.store.canAdoptStandaloneV6?.(requestId, records) !== true
    ) return false
    pending.adopting = true
    pending.onUnknown = onUnknown
    try {
      pending.assertPublish()
      pending.publish()
      if (this.store.markAdoptedStandaloneV6?.(requestId, records) !== true) {
        throw new Error('Agent creation policy adoption is uncertain')
      }
      pending.adopted = true
      this.changed()
      return true
    } catch {
      pending.failed = true
      try {
        onUnknown()
      } catch { /* write remains uncertain */ }
      return false
    } finally {
      pending.adopting = false
    }
  }

  protected adoptPendingStandaloneHostDomPolicy(
    requestId: string,
    records: readonly CordisXPermissionPolicyRecordV4[],
    afterPublish: () => void,
    onUnknown: () => void,
  ): boolean {
    const pending = this.pendingHostDomPolicyCommit
    if (
      !pending || pending.adopted || pending.adopting || pending.failed
      || JSON.stringify(pending.records) !== JSON.stringify(records)
      || this.store.canAdoptStandaloneV4?.(requestId, records) !== true
    ) return false
    pending.adopting = true
    pending.onUnknown = onUnknown
    try {
      pending.assertPublish()
      pending.publish()
      afterPublish()
      if (this.store.markAdoptedStandaloneV4?.(requestId, records) !== true) {
        throw new Error('Host UI permission adoption is uncertain')
      }
      pending.adopted = true
      this.changed()
      return true
    } catch {
      pending.failed = true
      try {
        onUnknown()
      } catch { /* the write remains uncertain */ }
      return false
    } finally {
      pending.adopting = false
    }
  }

  protected commitDomPolicyRecords(
    records: readonly CordisXPermissionPolicyRecordV3[],
    publish: () => void,
    assertCurrent: () => void = () => {},
    assertPublish: () => void = assertCurrent,
  ): Promise<void> {
    const task = this.domPolicyCommitTail.then(async () => {
      assertCurrent()
      const pending = {
        records: records.map(record => normalizePermissionPolicyRecordV3(record)),
        publish,
        assertPublish,
        adopted: false,
        adopting: false,
        failed: false,
      }
      this.pendingDomPolicyCommit = pending
      try {
        await this.persistV3(pending.records)
        if (pending.failed) throw new Error('Standalone permission adoption is uncertain')
        if (!pending.adopted) {
          assertPublish()
          publish()
          this.changed()
        }
      } catch (error) {
        if (pending.adopted || pending.failed) {
          try {
            this.pendingDomPolicyCommit?.onUnknown?.()
          } catch { /* the write remains uncertain */ }
        }
        throw error
      } finally {
        if (this.pendingDomPolicyCommit === pending) this.pendingDomPolicyCommit = undefined
      }
    })
    this.domPolicyCommitTail = task.catch(() => undefined)
    return task
  }

  /** Adopt only the exact standalone request currently waiting on its owner. */
  protected adoptPendingStandaloneDomPolicy(
    requestId: string,
    records: readonly CordisXPermissionPolicyRecordV3[],
    afterPublish: () => void,
    onUnknown: () => void,
  ): boolean {
    const pending = this.pendingDomPolicyCommit
    if (
      !pending || pending.adopted || pending.adopting || pending.failed
      || JSON.stringify(pending.records) !== JSON.stringify(records)
      || this.store.canAdoptStandaloneV3?.(requestId, records) !== true
    ) return false
    pending.adopting = true
    pending.onUnknown = onUnknown
    try {
      pending.assertPublish()
      pending.publish()
      afterPublish()
      if (this.store.markAdoptedStandaloneV3?.(requestId, records) !== true) {
        throw new Error('Standalone permission adoption is uncertain')
      }
      pending.adopted = true
      this.changed()
      return true
    } catch {
      pending.failed = true
      try {
        onUnknown()
      } catch { /* the write remains uncertain */ }
      return false
    } finally {
      pending.adopting = false
    }
  }

  protected persistV4(records: readonly CordisXPermissionPolicyRecordV4[]): Promise<void> {
    if (this.store.writeV4 === undefined) return Promise.reject(new Error('permission v4 persistence is unavailable'))
    return Promise.resolve(this.store.writeV4(records))
  }

  protected persistMixed(records: readonly CordisXPersistedPermissionPolicyRecord[]): Promise<void> {
    if (records.length === 0) return Promise.resolve()
    if (this.store.writeAll !== undefined) return Promise.resolve(this.store.writeAll(records))
    const v2 = records.filter(isPermissionPolicyRecordV2)
    const v4 = records.filter(isPermissionPolicyRecordV4)
    if (v2.length !== records.length && v4.length !== records.length) {
      return Promise.reject(new Error('atomic mixed-version permission persistence is unavailable'))
    }
    return v2.length > 0 ? this.persistV2(v2) : this.persistV4(v4)
  }

  protected binding(
    registration: Registration,
    operationId: string,
    requestId?: string,
  ): CordisXPermissionAuthorizationPlanV2['binding'] {
    return Object.freeze({
      operationId,
      runtimeGeneration: this.generation,
      ...(registration.generation.moduleGeneration === undefined ? {} : {
        moduleGeneration: registration.generation.moduleGeneration,
      }),
      ...(requestId === undefined ? {} : { requestId }),
    })
  }

  protected denied(identityKey: string, capability: CordisXPermissionCapabilityV2, requested: RequestedScope): void {
    const key = this.auditKey(identityKey, capability)
    const audit = this.audit.get(key) ?? { denialCount: 0 }
    audit.lastDeniedAt = isoNow(this.now)
    audit.lastRequested = requestedSnapshot(requested)
    audit.denialCount += 1
    this.audit.set(key, audit)
    this.changed()
  }

  protected auditKey(identityKey: string, capability: CordisXPermissionCapabilityV2): string {
    return `${identityKey}\u0000${capability}`
  }

  protected changed(): void {
    if (this.changeBatchDepth > 0) {
      this.changePending = true
      return
    }
    this.emitChanged()
  }

  protected batchChanges(operation: () => void): void {
    this.changeBatchDepth += 1
    try {
      operation()
    } finally {
      this.changeBatchDepth -= 1
      if (this.changeBatchDepth === 0 && this.changePending) {
        this.changePending = false
        this.emitChanged()
      }
    }
  }

  protected emitChanged(): void {
    for (const listener of this.listeners) {
      try {
        listener()
      } catch {
        // Permission state is authoritative; observer failures are isolated.
      }
    }
  }

  protected abstract scheduleDomCertificationExpiry(key: string, registration: Registration): void
  protected abstract clearDomCertificationTimer(key: string): void
  protected abstract migratePolicyRecordsV1(registration: Registration): void
  protected abstract clearDomGeneration(moduleGeneration?: string, identity?: CordisXPluginIdentity): void
  protected abstract clearHostDomGeneration(moduleGeneration?: string, identity?: CordisXPluginIdentity): void
  protected abstract fenceAgentRuntime(
    identity: CordisXPluginIdentity | undefined,
    code: AgentRuntimePermissionFence['code'],
    registrationToken?: object,
  ): void
  protected abstract migrateLegacy(registration: Registration): void
}
