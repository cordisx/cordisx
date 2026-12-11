import type { StartupDeclarationV1 } from '@cordisx/protocol/startup/v1'
import type { EntityTemplateDeclaration } from '@cordisx/protocol/entities/v1'
import type { PluginManifestManagedBackendServiceV14 } from '@cordisx/protocol/plugin-manifest/v14'
import type { PluginManifestContributionsV17 } from '../../plugin-manifest-contributions-v17.js'
import type { CordisXPluginActivationRecordV1, CordisXPluginDependencyV1 } from '../../plugin-lifecycle-contracts.js'

export type LocalPackageSourceKind = 'local-directory' | 'local-package' | 'downloaded-tarball'

export interface LocalPackageSource {
  readonly kind: LocalPackageSourceKind
  readonly path: string
  readonly downloadedFrom?: string
  readonly expectedIntegrity?: `sha256:${string}`
  /** Host-verified digest of the exact downloaded distribution archive. */
  readonly distributionIntegrity?: `sha256:${string}`
}

export interface CanonicalPackageSource {
  readonly kind: LocalPackageSourceKind
  readonly url: string
  readonly downloadedFrom?: string
  readonly distributionIntegrity?: `sha256:${string}`
}

export interface PackageIdentity {
  readonly pluginId: string
  readonly version: string
  readonly integrity: `sha256:${string}`
}

export type PackageDependency = CordisXPluginDependencyV1

/** Package-v2/v3/v4/v5 metadata. The referenced runtime manifest is a distinct object. */
export interface HostPackageManifest {
  readonly pluginId: string
  readonly version: string
  readonly entry: string
  readonly readme?: string
  readonly dependencies: readonly PackageDependency[]
  readonly compatibility: {
    readonly runtimeAbi: 1
    readonly protocolSchemas: readonly string[]
  }
  readonly distribution: {
    readonly mode: 'explicit-local-v1'
    readonly signature: 'unsupported'
  }
  readonly canonicalSource?: string
  readonly runtimeManifest: {
    readonly path: string
    readonly schema: string
    readonly digest: `sha256:${string}`
  }
  readonly permissionFingerprint: string
  readonly entityTemplates?: readonly EntityTemplateDeclaration[]
}

export type HostServiceConfigurationDeclaration =
  | { readonly kind: 'none' }
  | { readonly kind: 'host'; readonly schema: string; readonly configApplies: 'restart' }

export interface HostRuntimeServiceDeclaration {
  readonly id: string
  readonly kind: string
  readonly entry: string
  readonly configuration?: HostServiceConfigurationDeclaration
}

export interface HostPlatformProviderServiceDeclaration {
  readonly id: string
  readonly kind: 'platform-provider'
  readonly owner: 'host'
  readonly schema: string
  readonly applicationMode: 'service-restart' | 'app-restart'
  readonly entry: string
}

export interface HostResolvedRuntimeManifest {
  readonly startup?: StartupDeclarationV1
  readonly contributions?: PluginManifestContributionsV17
  readonly $schema: string
  readonly schemaVersion: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 | 16 | 17
  readonly id: string
  readonly name?: string
  readonly capabilities: readonly unknown[]
  readonly services?: readonly (
    | HostRuntimeServiceDeclaration
    | HostPlatformProviderServiceDeclaration
    | PluginManifestManagedBackendServiceV14
  )[]
  readonly execution?: Readonly<
    { readonly realm: 'isolated-worker'; readonly interfaces: readonly ['ui.transient-canvas/v1'] }
  >
}

export interface ResolvedPackageCandidate {
  readonly packageManifest: HostPackageManifest
  readonly runtimeManifest: HostResolvedRuntimeManifest
}

export interface PackageManifestResolver {
  resolve(snapshotRoot: string): Promise<ResolvedPackageCandidate>
}

export type PackageResolutionBoundary = 'plan' | 'stage' | 'publish' | 'rollback'

export interface PackageActivationTuple {
  readonly profileId: string
  readonly revision: number
  readonly lastGoodRevision: number
  readonly runtimeGeneration: string
  readonly plugins: CordisXPluginActivationRecordV1['plugins']
}

export interface PackageCandidatePlan {
  readonly transactionId: string
  readonly transactionEpoch: string
  /** Host-authoritative journal fingerprint used only to bind private receipts. */
  readonly candidateFingerprint: string
  readonly boundary: PackageResolutionBoundary
  readonly profileActivationRevision: number
  readonly expectedRegistryEpoch: number
  readonly afterRegistryEpoch: number
  readonly expected: PackageActivationTuple
  readonly current: PackageActivationTuple
  readonly after: PackageActivationTuple
  readonly lastGood: PackageActivationTuple
  readonly affectedPluginIds: readonly string[]
  readonly activationOrder: readonly string[]
  readonly drainOrder: readonly string[]
}

export interface PackageRuntimeObservation {
  readonly profileActivationRevision: number
  readonly registryEpoch: number
  readonly runtimeGeneration: string
  readonly plugins: Readonly<
    Record<string, {
      readonly version: string
      readonly digest: `sha256:${string}`
      readonly moduleGeneration: string
      readonly dependencies: readonly PackageDependency[]
    }>
  >
}

declare const candidateTokenBrand: unique symbol
declare const impactTokenBrand: unique symbol
declare const permissionReviewIdBrand: unique symbol
declare const permissionReviewTokenBrand: unique symbol
declare const rollbackTokenBrand: unique symbol

export type PackageCandidateToken = string & { readonly [candidateTokenBrand]: true }
export type PackageImpactToken = string & { readonly [impactTokenBrand]: true }
export type HostPermissionReviewId = string & { readonly [permissionReviewIdBrand]: true }
export type HostPermissionReviewToken = string & { readonly [permissionReviewTokenBrand]: true }
export type PackageRollbackToken = string & { readonly [rollbackTokenBrand]: true }

export class PackageLifecycleError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'PackageLifecycleError'
  }
}
