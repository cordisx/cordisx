import type { IncomingMessage } from 'node:http'
import type { HomeConfigAuthProviderConfig } from '../config/home-config-web-auth.js'

export type AuthProviderKind = 'oauth2' | 'oidc' | 'local'

export interface VerifiedExternalIdentity {
  readonly providerId: string
  readonly subject: string
  readonly displayName: string
  readonly avatarUrl?: string
  readonly meta?: Readonly<Record<string, string>>
}

export interface AuthProviderConfigFieldOption {
  readonly value: string | number | boolean
  readonly label: string
  readonly labelEn?: string
}

export interface AuthProviderConfigFieldDescriptor {
  readonly key: string
  readonly label: string
  readonly labelEn?: string
  readonly type: 'boolean' | 'string' | 'number' | 'integer' | 'enum' | 'select' | 'radio'
  readonly placeholder?: string
  readonly description?: string
  readonly descriptionEn?: string
  readonly required?: boolean
  readonly secret?: boolean
  readonly readOnly?: boolean
  readonly copyable?: boolean
  readonly defaultValue?: unknown
  readonly min?: number
  readonly max?: number
  readonly step?: number
  readonly options?: readonly AuthProviderConfigFieldOption[]
  readonly icon?: import('../contracts.js').CordisXConfigFormIcon
}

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
  readonly env: NodeJS.ProcessEnv
  readonly providerConfig: HomeConfigAuthProviderConfig | undefined
  readonly fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>
  readonly apiBaseUrl?: string
}

/**
 * Pluggable authentication provider contract (`ManagerAuthProviderV1`).
 * Host Auth Core delegates provider-specific login/callback flows strictly through this interface.
 */
export interface ManagerAuthProviderV1 {
  readonly id: string
  readonly label: string
  readonly labelEn?: string
  readonly kind: AuthProviderKind
  /** Optional provider icon (data:image/* URL, https: URL, or HostIcon token). */
  readonly icon?: string
  isEnabled(config: HomeConfigAuthProviderConfig | undefined): boolean
  describeConfig?(
    config: HomeConfigAuthProviderConfig | undefined,
    context: ManagerAuthProviderContext,
  ): Promise<AuthProviderConfigSummary> | AuthProviderConfigSummary
  buildAuthorizeRedirect(
    request: IncomingMessage,
    context: ManagerAuthProviderContext,
  ): Promise<{ readonly redirectUrl: string; readonly stateCookie?: string }>
  handleCallback(
    request: IncomingMessage,
    url: URL,
    context: ManagerAuthProviderContext,
  ): Promise<
    | { readonly ok: true; readonly identity: VerifiedExternalIdentity; readonly clearCookies?: readonly string[] }
    | { readonly ok: false; readonly errorCode: string; readonly clearCookies?: readonly string[] }
  >
}

export class AuthProviderRegistry {
  private readonly providers = new Map<string, ManagerAuthProviderV1>()

  register(provider: ManagerAuthProviderV1): void {
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(provider.id)) {
      throw new Error(`Invalid auth provider id: ${provider.id}`)
    }
    this.providers.set(provider.id, provider)
  }

  unregister(providerId: string): boolean {
    return this.providers.delete(providerId)
  }

  get(providerId: string): ManagerAuthProviderV1 | undefined {
    return this.providers.get(providerId)
  }

  list(): readonly ManagerAuthProviderV1[] {
    return [...this.providers.values()]
  }
}

export const defaultAuthProviderRegistry = new AuthProviderRegistry()

/** Register a pluggable auth provider (used by built-in or external auth plugins). */
export function registerAuthProvider(provider: ManagerAuthProviderV1): void {
  defaultAuthProviderRegistry.register(provider)
}
