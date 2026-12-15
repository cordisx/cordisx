import type { HomeConfigAuthProviderConfig, HomeConfigWebAccess } from '../../../config/home-config-web-auth.js'
import type { AuthProviderConfigFieldDescriptor, AuthProviderKind } from '../../../cli/manager-auth-providers.js'

export interface AuthProviderSettingsItem {
  readonly id: string
  readonly label: string
  readonly labelEn?: string
  readonly kind: AuthProviderKind
  readonly enabled: boolean
  readonly allowRegistration?: boolean
  readonly defaultRoleId?: string | null
  readonly configured: boolean
  readonly callbackUrl?: string
  readonly summary?: string
  readonly summaryEn?: string
  readonly fields?: readonly AuthProviderConfigFieldDescriptor[]
  readonly config: HomeConfigAuthProviderConfig
}

export interface AuthProviderTypeDescriptor {
  readonly type: string
  readonly label: string
  readonly labelEn?: string
  readonly protocol?: AuthProviderKind | string
  readonly kind?: AuthProviderKind | string
  readonly description?: string
  readonly descriptionEn?: string
  readonly icon?: string
  readonly defaultDisplayName?: string
  readonly defaultDisplayNameEn?: string
  readonly configFields?: readonly AuthProviderConfigFieldDescriptor[]
  readonly fields?: readonly AuthProviderConfigFieldDescriptor[]
}

export interface AuthProviderInstanceItem {
  readonly id: string
  readonly type: string
  readonly typeLabel?: string
  readonly typeLabelEn?: string
  readonly protocol?: AuthProviderKind | string
  readonly kind?: AuthProviderKind | string
  readonly displayName: string
  readonly displayNameEn?: string
  readonly enabled: boolean
  readonly allowRegistration?: boolean
  readonly defaultRoleId?: string | null
  readonly ready?: boolean
  readonly configured?: boolean
  readonly statusNote?: string
  readonly statusNoteEn?: string
  readonly summary?: string
  readonly summaryEn?: string
  readonly callbackUrl?: string
  readonly fields?: readonly AuthProviderConfigFieldDescriptor[]
  readonly configFields?: readonly AuthProviderConfigFieldDescriptor[]
  readonly config?: Record<string, unknown>
}

export interface NormalizedAuthLoginInstance {
  readonly id: string
  readonly type: string
  readonly typeLabel: string
  readonly typeLabelEn?: string
  readonly protocol: AuthProviderKind | string
  readonly displayName: string
  readonly displayNameEn?: string
  readonly enabled: boolean
  readonly allowRegistration: boolean
  readonly defaultRoleId?: string
  readonly ready: boolean
  readonly statusNote?: string
  readonly statusNoteEn?: string
  readonly callbackUrl?: string
  readonly fields: readonly AuthProviderConfigFieldDescriptor[]
  readonly config: Record<string, unknown>
}

export type AuthApprovalMode = 'approval' | 'auto-approve'
export type AuthOnboardingMode = 'approval' | 'auto-approve' | 'invite-only'

export interface AuthOnboardingPolicy {
  readonly allowLogin?: boolean
  readonly allowRegistration?: boolean
  readonly approvalMode?: AuthApprovalMode
  /** Legacy shorthand mapped cleanly to `allowRegistration: false` when `'invite-only'`. */
  readonly mode?: AuthOnboardingMode
  readonly defaultRoleId?: string
  readonly requireApplicationNote?: boolean
}

export interface NormalizedAuthOnboardingPolicy {
  readonly allowLogin: boolean
  readonly allowRegistration: boolean
  readonly approvalMode: AuthApprovalMode
  readonly defaultRoleId: string
  readonly requireApplicationNote: boolean
}

export interface AuthOnboardingRoleOption {
  readonly id: string
  readonly label: string
  readonly labelEn?: string
}

export interface AuthSettingsPayload {
  readonly webAccess?: HomeConfigWebAccess
  readonly providers?: readonly AuthProviderSettingsItem[]
  readonly providerTypes?: readonly AuthProviderTypeDescriptor[]
  readonly instances?: readonly AuthProviderInstanceItem[]
  readonly onboardingPolicy?: AuthOnboardingPolicy
  readonly onboardingRoles?: readonly AuthOnboardingRoleOption[]
}

export function normalizeOnboardingPolicy(policy: AuthOnboardingPolicy): NormalizedAuthOnboardingPolicy {
  const allowLogin = policy.allowLogin ?? true
  const allowRegistration = policy.allowRegistration ?? (policy.mode === 'invite-only' ? false : true)
  const approvalMode: AuthApprovalMode = policy.approvalMode === 'auto-approve'
      || (policy.approvalMode === undefined && policy.mode === 'auto-approve')
    ? 'auto-approve'
    : 'approval'
  const defaultRoleId = typeof policy.defaultRoleId === 'string' && policy.defaultRoleId.trim()
    ? policy.defaultRoleId.trim()
    : 'member'
  return {
    allowLogin,
    allowRegistration,
    approvalMode,
    defaultRoleId,
    requireApplicationNote: Boolean(policy.requireApplicationNote),
  }
}

export function normalizeAuthSettingsPayload(payload: AuthSettingsPayload): {
  readonly supportsInstances: boolean
  readonly providerTypes: readonly AuthProviderTypeDescriptor[]
  readonly instances: readonly NormalizedAuthLoginInstance[]
  readonly onboardingPolicy?: NormalizedAuthOnboardingPolicy
  readonly onboardingRoles?: readonly AuthOnboardingRoleOption[]
} {
  const providerTypes = Array.isArray(payload.providerTypes) ? payload.providerTypes : []
  const typeById = new Map(providerTypes.map(item => [item.type, item]))
  const hasExplicitInstances = Array.isArray(payload.instances)
  const supportsInstances = hasExplicitInstances || providerTypes.length > 0

  const instances: NormalizedAuthLoginInstance[] = hasExplicitInstances
    ? payload.instances!.map(item => {
      const driver = typeById.get(item.type)
      const protocol = item.protocol ?? item.kind ?? driver?.protocol ?? driver?.kind ?? 'oauth2'
      const typeLabel = item.typeLabel ?? driver?.label ?? item.type
      const typeLabelEn = item.typeLabelEn ?? driver?.labelEn
      const fields = item.fields ?? item.configFields ?? driver?.configFields ?? driver?.fields ?? []
      const statusNote = item.statusNote ?? item.summary
      const statusNoteEn = item.statusNoteEn ?? item.summaryEn
      const defaultRoleId = typeof item.defaultRoleId === 'string' && item.defaultRoleId.trim()
        ? item.defaultRoleId.trim()
        : undefined
      return {
        id: item.id,
        type: item.type,
        typeLabel,
        ...(typeLabelEn === undefined ? {} : { typeLabelEn }),
        protocol,
        displayName: item.displayName,
        ...(item.displayNameEn === undefined ? {} : { displayNameEn: item.displayNameEn }),
        enabled: item.enabled,
        allowRegistration: item.allowRegistration ?? true,
        ...(defaultRoleId === undefined ? {} : { defaultRoleId }),
        ready: item.ready ?? item.configured ?? false,
        ...(statusNote === undefined ? {} : { statusNote }),
        ...(statusNoteEn === undefined ? {} : { statusNoteEn }),
        ...(item.callbackUrl === undefined ? {} : { callbackUrl: item.callbackUrl }),
        fields,
        config: asRecord(item.config),
      }
    })
    : (payload.providers ?? []).map(item => {
      const driver = typeById.get(item.id)
      const defaultRoleId = typeof item.defaultRoleId === 'string' && item.defaultRoleId.trim()
        ? item.defaultRoleId.trim()
        : undefined
      return {
        id: item.id,
        type: item.id,
        typeLabel: driver?.label ?? item.label,
        ...(driver?.labelEn ?? item.labelEn ? { typeLabelEn: driver?.labelEn ?? item.labelEn } : {}),
        protocol: item.kind,
        displayName: item.label,
        ...(item.labelEn === undefined ? {} : { displayNameEn: item.labelEn }),
        enabled: item.enabled,
        allowRegistration: item.allowRegistration ?? true,
        ...(defaultRoleId === undefined ? {} : { defaultRoleId }),
        ready: item.configured,
        ...(item.summary === undefined ? {} : { statusNote: item.summary }),
        ...(item.summaryEn === undefined ? {} : { statusNoteEn: item.summaryEn }),
        ...(item.callbackUrl === undefined ? {} : { callbackUrl: item.callbackUrl }),
        fields: item.fields ?? [],
        config: asRecord(item.config),
      }
    })

  return {
    supportsInstances,
    providerTypes,
    instances,
    ...(payload.onboardingPolicy === undefined
      ? {}
      : { onboardingPolicy: normalizeOnboardingPolicy(payload.onboardingPolicy) }),
    ...(payload.onboardingRoles === undefined ? {} : { onboardingRoles: payload.onboardingRoles }),
  }
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

export function formatShareExpiry(expiresAt: string | null, zh: boolean): string {
  if (!expiresAt) return zh ? '永不过期' : 'Never expires'
  const diffMs = Date.parse(expiresAt) - Date.now()
  if (!Number.isFinite(diffMs) || diffMs <= 0) return zh ? '已过期' : 'Expired'
  const hours = Math.ceil(diffMs / 3_600_000)
  if (hours < 24) return zh ? `剩余 ${hours} 小时` : `${hours}h left`
  const days = Math.ceil(hours / 24)
  return zh ? `剩余 ${days} 天` : `${days}d left`
}
