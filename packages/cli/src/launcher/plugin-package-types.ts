import type { PluginRuntimeManifestV16 } from '@cordisx/protocol/plugin-manifest/v16'
import type { PluginRuntimeManifestV17 } from '../plugin-manifest-contributions-v17.js'
import type { PluginRuntimeManifestV15 } from '@cordisx/protocol/plugin-manifest/v15'
import type { CordisXPluginManifestV11 } from '../usage-permissions.js'
import type { CordisXPluginManifestV12, CordisXPluginManifestV13 } from '../runtime-exact-request-permissions.js'
import type {
  PluginManifestManagedBackendServiceV14,
  PluginRuntimeManifestV14,
} from '@cordisx/protocol/plugin-manifest/v14'
import type { CordisXPluginManifestV10 } from '../extension-point-interaction-permissions.js'
import type {
  CordisXPluginManifestV4,
  CordisXPluginManifestV5,
  CordisXPluginManifestV6,
  CordisXPluginManifestV7,
  CordisXPluginManifestV8,
  CordisXPluginManifestV9,
  CordisXPluginServiceDeclarationV9,
} from '../permission-contracts.js'
import type { CordisXPluginManifestV1 } from '../platform-contracts.js'
import type { CordisXPluginPackageManifestV1 } from '../plugin-lifecycle-contracts.js'
import type { EntityTemplatePayload } from './entity-directory.js'
import type { BuiltPluginGenerationArtifact } from './production-plugin-build.js'
import type { ManagedServicePackageResource } from './managed-service-package-resources.js'

export interface StagedPluginPackage {
  readonly manifest: Omit<CordisXPluginPackageManifestV1, 'runtimeManifest'> & {
    readonly runtimeManifest:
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
      | PluginRuntimeManifestV16
      | PluginRuntimeManifestV17
      | PluginRuntimeManifestV14
      | PluginRuntimeManifestV15
  }
  readonly digest: `sha256:${string}`
  /** Exact downloaded distribution digest, when independently verified by the Host. */
  readonly artifactIntegrity?: `sha256:${string}`
  readonly moduleSource: string
  readonly artifactSource: string
  /** Private, integrity-checked Node command and Skill resources. */
  readonly agentToolsText?: string
  readonly browserArtifact?: BuiltPluginGenerationArtifact
  readonly serviceModules: readonly StagedPluginServiceModule[]
  readonly managedServiceResources: readonly ManagedServicePackageResource[]
  readonly entityTemplates: readonly EntityTemplatePayload[]
  readonly readme?: string
  readonly readmes?: Readonly<Record<string, string>>
  readonly documents?: readonly import('@cordisx/protocol/plugin-documents/v1').PluginDocumentReadbackV1[]
  readonly identitySource: string
}

export interface StagedPluginServiceModule {
  readonly declaration: CordisXPluginServiceDeclarationV9 | PluginManifestManagedBackendServiceV14
  readonly moduleSource: string
}
