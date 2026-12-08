import type { HomeConfigProfile } from '../config/home-config.js'
import type { CordisXConfigPlugin } from '../launcher/config.js'
import type { PluginActivationStore } from '../launcher/plugin-activation.js'
import type { OwnerRendererLifecycle } from './owner-renderer-lifecycle.js'
import type { ManagerRendererCommandPeer } from './manager-renderer-peer.js'
import type { createManagerManagedServiceUIBridge } from './manager-managed-service-ui.js'
import type { ServiceRendererParticipants } from './service-renderer-participant.js'
import type { InstalledChannelOwner } from './service-renderer-installed-channel.js'
import type { ManagerPermissionProofAuthority } from './manager-permission-proof-authority.js'
import type { DesktopConfigurationReservation } from '../launcher/desktop-configuration-reservation.js'
import type { createCertifiedWebSigner } from './certified-web-signer.js'
import type { DesktopConfigProjector } from './desktop-manager-config-eligibility.js'
import type { WebDevelopmentCandidate, WebDevelopmentGeneration } from '../launcher/web-development-generation.js'
import type {
  ServiceRendererConfiguredChannelInput as ConfiguredChannel,
  ServiceRendererSnapshot as Snapshot,
} from './service-renderer-bootstrap-state.js'

/** Inputs fixed by the service owner for this renderer generation. */
export interface ServiceRendererBootstrapOptions {
  readonly homeDir: string
  readonly configPath: string
  readonly appId: string
  readonly profileId: string
  readonly generation: string
  /** Launcher-owned source generation; never accepted from a renderer or plugin. */
  readonly webDevelopment?: {
    readonly owner: WebDevelopmentGeneration
    readonly candidate?: WebDevelopmentCandidate
  }
  readonly certifiedWebSigner?: ReturnType<typeof createCertifiedWebSigner>
  /** Exact Host-only startup input selected by this owner before launching managed services. */
  readonly ownerStartupConfig?: HomeConfigProfile['managedServiceStartupConfig']
  readonly lifecycle: OwnerRendererLifecycle
  readonly participants: ServiceRendererParticipants
  readonly store: PluginActivationStore
  readonly managedServiceUI?: ReturnType<typeof createManagerManagedServiceUIBridge>
  /** Desktop owner-selected configured graphs; never replaced by a later file edit. */
  readonly selectedConfiguredPlugins?: readonly CordisXConfigPlugin[]
  /** Fence cooperative Home policy and configured-plugin writers while snapshots are active. */
  readonly protectProfileInputs?: boolean
  /** Service owner may resolve its own bundled Channel archive. */
  readonly serviceOwnerBundledChannel?: boolean
  readonly dynamicManagedServiceUI?: boolean
  /** Owner-selected experimental, read-only configured Channel composition. */
  readonly experimentalConfiguredChannel?: ConfiguredChannel
  /** Installed Channel may remain service-owned when its Web graph is unavailable. */
  readonly installedChannelOwner?: () => InstalledChannelOwner | undefined
  readonly detachedChannelSwitch?: (active: Snapshot['active']) => boolean
  /** The production owner also supplied the coordinated Channel configuration bridge. */
  readonly experimentalChannelServiceConfig?: boolean
  readonly experimentalChannelControl?: boolean
  readonly experimentalChannelReconnect?: boolean
  readonly experimentalChannelCredentials?: boolean
  /** Owner-created verifier, enabled only with an independently coordinated policy channel. */
  readonly permissionProof?:
    & Pick<ManagerPermissionProofAuthority, 'register'>
    & Partial<Pick<ManagerPermissionProofAuthority, 'authorizeLifecycle'>>
  /** Service owner has a coordinated policy channel for configured Channel UI. */
  readonly experimentalConfiguredPermissionPolicy?: boolean
  /** Service owner has the same policy handoff for eligible configured plugin graphs. */
  readonly experimentalConfiguredPluginPermissionPolicy?: boolean
  /** Service owner has a coordinated policy channel for installed Manager UI graphs. */
  readonly experimentalInstalledPermissionPolicy?: boolean
  /** Service owner only: the full lifecycle federation and owner plan cleanup are available. */
  readonly restrictedManagement?: {
    readonly available: () => boolean
    readonly discardPlan: (token: string) => void
  }
  /** Desktop owner only: read schema-redacted values from its existing authorized seat. */
  readonly projectPluginConfig?: DesktopConfigProjector
  /** Reprove configuration after a coordinated Desktop generation change. */
  readonly reserveDesktopConfig?: (
    peers: readonly ManagerRendererCommandPeer[],
  ) => Promise<DesktopConfigurationReservation>
  /** Available only after the Desktop owner's native config bridge is installed. */
  readonly desktopPackageConfigEnabled?: () => boolean
}
