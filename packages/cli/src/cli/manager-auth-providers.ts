import type { IncomingMessage } from 'node:http'
import type { HomeConfigAuthProviderConfig } from '../config/home-config-web-auth.js'
import {
  AUTH_PROVIDER_ID_PATTERN,
  type AuthProviderAuthorizationInputV1,
  type AuthProviderAuthorizationResultV1,
  type AuthProviderCallbackInputV1,
  type AuthProviderCallbackResultV1,
  type AuthProviderConfigFieldDescriptorV1,
  type AuthProviderConfigFieldOptionV1,
  type AuthProviderConfigFieldVisibilityV1,
  type AuthProviderHostContextV1,
  type AuthProviderKind,
  type AuthProviderPluginV1,
  type AuthProviderProtocolV1,
  type AuthProviderRefreshProfileInputV1,
  type AuthProviderStatusV1,
  CORDISX_AUTH_PROVIDER_CONTRACT_V1,
  isAuthProviderPluginV1,
  type VerifiedExternalIdentityV1,
} from '../auth-provider-contract.js'

export type {
  AuthProviderAuthorizationInputV1,
  AuthProviderAuthorizationResultV1,
  AuthProviderCallbackInputV1,
  AuthProviderCallbackResultV1,
  AuthProviderConfigFieldDescriptorV1,
  AuthProviderConfigFieldOptionV1,
  AuthProviderConfigFieldVisibilityV1,
  AuthProviderHostContextV1,
  AuthProviderKind,
  AuthProviderPluginV1,
  AuthProviderProtocolV1,
  AuthProviderRefreshProfileInputV1,
  AuthProviderStatusV1,
  VerifiedExternalIdentityV1,
}

export type VerifiedExternalIdentity = VerifiedExternalIdentityV1
export type AuthProviderConfigFieldOption = AuthProviderConfigFieldOptionV1
export type AuthProviderConfigFieldVisibility = AuthProviderConfigFieldVisibilityV1
export type AuthProviderConfigFieldDescriptor = AuthProviderConfigFieldDescriptorV1

export interface AuthProviderConfigSummary {
  readonly configured: boolean
  readonly callbackUrl?: string
  readonly summary?: string
  readonly summaryEn?: string
  readonly fields?: readonly AuthProviderConfigFieldDescriptor[]
}

export interface ManagerAuthProviderContext {
  readonly homeDir: string | undefined
  readonly profileId: string
  readonly publicOrigin: string
  readonly secure: boolean
  readonly cookieSuffix?: string
  readonly env: NodeJS.ProcessEnv
  readonly providerConfig: HomeConfigAuthProviderConfig | undefined
  readonly fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>
  readonly apiBaseUrl?: string
  readonly resolveChannelAppCredentials?: AuthProviderHostContextV1['resolveChannelAppCredentials']
  readonly resolveSecretEnv?: AuthProviderHostContextV1['resolveSecretEnv']
}

/**
 * Legacy Host-internal auth provider interface retained for programmatic test compatibility.
 * External plugins should implement `AuthProviderPluginV1` (`cordisx.auth-provider/v1`).
 */
export interface ManagerAuthProviderV1 {
  readonly id: string
  readonly label: string
  readonly labelEn?: string
  readonly kind: AuthProviderKind
  /** Optional provider icon (data:image/* URL, https: URL, or HostIcon token). */
  readonly icon?: string
  readonly badgeColor?: string
  isEnabled(config: HomeConfigAuthProviderConfig | undefined): boolean
  describeConfig?(
    config: HomeConfigAuthProviderConfig | undefined,
    context: ManagerAuthProviderContext,
  ): Promise<AuthProviderConfigSummary> | AuthProviderConfigSummary
  buildAuthorizeRedirect(
    request: IncomingMessage,
    context: ManagerAuthProviderContext,
  ): Promise<{ readonly redirectUrl: string; readonly stateCookie?: string; readonly cookies?: readonly string[] }>
  handleCallback(
    request: IncomingMessage,
    url: URL,
    context: ManagerAuthProviderContext,
  ): Promise<
    | { readonly ok: true; readonly identity: VerifiedExternalIdentity; readonly clearCookies?: readonly string[] }
    | { readonly ok: false; readonly errorCode: string; readonly clearCookies?: readonly string[] }
  >
}

export type AnyAuthProvider = AuthProviderPluginV1 | ManagerAuthProviderV1

/**
 * Normalized runtime representation stored inside `ManagerAuthProviderRegistry`.
 * Exposes both the canonical `cordisx.auth-provider/v1` API and legacy adapter properties.
 */
export interface RegisteredAuthProvider extends AuthProviderPluginV1 {
  readonly label: string
  readonly labelEn?: string
  readonly kind: AuthProviderKind
  isEnabled(config: HomeConfigAuthProviderConfig | undefined): boolean
  describeConfig(
    config: HomeConfigAuthProviderConfig | undefined,
    context: ManagerAuthProviderContext,
  ): Promise<AuthProviderConfigSummary>
  buildAuthorizeRedirect(
    request: IncomingMessage,
    context: ManagerAuthProviderContext,
  ): Promise<AuthProviderAuthorizationResultV1>
}

function toHostContext(
  providerId: string,
  context: ManagerAuthProviderContext,
): AuthProviderHostContextV1 {
  return {
    homeDir: context.homeDir,
    profileId: context.profileId,
    publicOrigin: context.publicOrigin,
    callbackUrl: `${context.publicOrigin}/api/auth/providers/${encodeURIComponent(providerId)}/callback`,
    secure: context.secure,
    ...(context.cookieSuffix ? { cookieSuffix: context.cookieSuffix } : {}),
    env: context.env,
    ...(context.fetchImpl ? { fetchImpl: context.fetchImpl } : {}),
    ...(context.apiBaseUrl ? { apiBaseUrl: context.apiBaseUrl } : {}),
    ...(context.resolveChannelAppCredentials
      ? { resolveChannelAppCredentials: context.resolveChannelAppCredentials }
      : {}),
    ...(context.resolveSecretEnv ? { resolveSecretEnv: context.resolveSecretEnv } : {}),
  }
}

function toLegacyContext(
  config: HomeConfigAuthProviderConfig | undefined,
  hostCtx: AuthProviderHostContextV1,
): ManagerAuthProviderContext {
  return {
    homeDir: hostCtx.homeDir,
    profileId: hostCtx.profileId,
    publicOrigin: hostCtx.publicOrigin,
    secure: hostCtx.secure,
    ...(hostCtx.cookieSuffix ? { cookieSuffix: hostCtx.cookieSuffix } : {}),
    env: hostCtx.env as NodeJS.ProcessEnv,
    providerConfig: config,
    ...(hostCtx.fetchImpl ? { fetchImpl: hostCtx.fetchImpl } : {}),
    ...(hostCtx.apiBaseUrl ? { apiBaseUrl: hostCtx.apiBaseUrl } : {}),
    ...(hostCtx.resolveChannelAppCredentials
      ? { resolveChannelAppCredentials: hostCtx.resolveChannelAppCredentials }
      : {}),
    ...(hostCtx.resolveSecretEnv ? { resolveSecretEnv: hostCtx.resolveSecretEnv } : {}),
  }
}

/** Normalize either a `cordisx.auth-provider/v1` plugin or a legacy `ManagerAuthProviderV1` into a canonical runtime provider. */
export function normalizeAuthProvider(provider: AnyAuthProvider): RegisteredAuthProvider {
  if (isAuthProviderPluginV1(provider)) {
    const checkEnabled = (config: HomeConfigAuthProviderConfig | undefined) =>
      provider.isEnabled ? provider.isEnabled(config) : config?.enabled === true
    return {
      contract: CORDISX_AUTH_PROVIDER_CONTRACT_V1,
      id: provider.id,
      displayName: provider.displayName,
      ...(provider.displayNameEn ? { displayNameEn: provider.displayNameEn } : {}),
      ...(provider.defaultDisplayName ? { defaultDisplayName: provider.defaultDisplayName } : {}),
      ...(provider.defaultDisplayNameEn ? { defaultDisplayNameEn: provider.defaultDisplayNameEn } : {}),
      ...(provider.description ? { description: provider.description } : {}),
      ...(provider.descriptionEn ? { descriptionEn: provider.descriptionEn } : {}),
      label: provider.displayName,
      ...(provider.displayNameEn ? { labelEn: provider.displayNameEn } : {}),
      protocol: provider.protocol,
      kind: provider.protocol,
      ...(provider.icon ? { icon: provider.icon } : {}),
      ...(provider.badgeColor ? { badgeColor: provider.badgeColor } : {}),
      ...(provider.configFields ? { configFields: provider.configFields } : {}),
      isEnabled: checkEnabled,
      async getStatus(config, hostCtx) {
        const status = await provider.getStatus(config, hostCtx)
        const configFields = status.configFields ?? provider.configFields
        return {
          ...status,
          ...(configFields ? { configFields } : {}),
        }
      },
      async describeConfig(config, context) {
        const status = await provider.getStatus(config, toHostContext(provider.id, context))
        const fields = status.configFields ?? provider.configFields
        return {
          configured: status.configured,
          ...(status.callbackUrl ? { callbackUrl: status.callbackUrl } : {}),
          ...(status.summary ? { summary: status.summary } : {}),
          ...(status.summaryEn ? { summaryEn: status.summaryEn } : {}),
          ...(fields ? { fields } : {}),
        }
      },
      async createAuthorizationRequest(input) {
        return await provider.createAuthorizationRequest(input)
      },
      async buildAuthorizeRedirect(request, context) {
        return await provider.createAuthorizationRequest({
          request,
          config: context.providerConfig,
          hostCtx: toHostContext(provider.id, context),
        })
      },
      async handleCallback(input) {
        return await provider.handleCallback(input)
      },
      ...(provider.refreshProfile
        ? {
          refreshProfile: (input: AuthProviderRefreshProfileInputV1) => provider.refreshProfile!(input),
        }
        : {}),
    }
  }

  const protocol: AuthProviderProtocolV1 = provider.kind === 'oauth2' || provider.kind === 'oidc'
    ? provider.kind
    : 'custom'
  return {
    contract: CORDISX_AUTH_PROVIDER_CONTRACT_V1,
    id: provider.id,
    displayName: provider.label,
    ...(provider.labelEn ? { displayNameEn: provider.labelEn } : {}),
    label: provider.label,
    ...(provider.labelEn ? { labelEn: provider.labelEn } : {}),
    protocol,
    kind: provider.kind,
    ...(provider.icon ? { icon: provider.icon } : {}),
    ...(provider.badgeColor ? { badgeColor: provider.badgeColor } : {}),
    isEnabled: config => provider.isEnabled(config),
    async getStatus(config, hostCtx) {
      if (!provider.describeConfig) return { configured: provider.isEnabled(config) }
      const desc = await provider.describeConfig(config, toLegacyContext(config, hostCtx))
      return {
        configured: desc.configured,
        ...(desc.callbackUrl ? { callbackUrl: desc.callbackUrl } : {}),
        ...(desc.summary ? { summary: desc.summary } : {}),
        ...(desc.summaryEn ? { summaryEn: desc.summaryEn } : {}),
        ...(desc.fields ? { configFields: desc.fields } : {}),
      }
    },
    async describeConfig(config, context) {
      if (!provider.describeConfig) return { configured: provider.isEnabled(config) }
      return await provider.describeConfig(config, context)
    },
    async createAuthorizationRequest(input) {
      return await provider.buildAuthorizeRedirect(input.request, toLegacyContext(input.config, input.hostCtx))
    },
    async buildAuthorizeRedirect(request, context) {
      return await provider.buildAuthorizeRedirect(request, context)
    },
    async handleCallback(input) {
      return await provider.handleCallback(input.request, input.url, toLegacyContext(input.config, input.hostCtx))
    },
  }
}

export class ManagerAuthProviderRegistry {
  private readonly providers = new Map<string, RegisteredAuthProvider>()

  register(provider: AnyAuthProvider): RegisteredAuthProvider {
    if (!AUTH_PROVIDER_ID_PATTERN.test(provider.id)) {
      throw new Error(`Invalid auth provider id: ${provider.id}`)
    }
    const normalized = normalizeAuthProvider(provider)
    this.providers.set(normalized.id, normalized)
    return normalized
  }

  unregister(providerId: string): boolean {
    return this.providers.delete(providerId)
  }

  get(providerId: string): RegisteredAuthProvider | undefined {
    return this.providers.get(providerId)
  }

  list(): readonly RegisteredAuthProvider[] {
    return [...this.providers.values()]
  }
}

/** Backward-compatible alias for `ManagerAuthProviderRegistry`. */
export const AuthProviderRegistry = ManagerAuthProviderRegistry
export type AuthProviderRegistry = ManagerAuthProviderRegistry

export const defaultAuthProviderRegistry = new ManagerAuthProviderRegistry()

/** Register a pluggable auth provider (used by external auth plugins, runtime loaders, and tests). */
export function registerAuthProvider(provider: AnyAuthProvider): RegisteredAuthProvider {
  return defaultAuthProviderRegistry.register(provider)
}
