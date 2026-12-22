import type { BrandIconV1 } from '@cordisx/protocol/brand-icon/v1'
import type { ProviderBrandChoice } from './model-selector-branding.js'

/**
 * Manager-page contract for the top-level `model-service` providers in the
 * CordisX home config. Keys are write-only: a read reports only whether the
 * declared environment variable has a value.
 */

/** Codex-only provider options. Omission uses native defaults; false and zero are explicit values. */
export interface ModelServiceCodexOptions {
  readonly http_headers?: Readonly<Record<string, string>>
  readonly env_http_headers?: Readonly<Record<string, string>>
  readonly supports_websockets?: boolean
  readonly request_max_retries?: number
  readonly stream_max_retries?: number
  readonly stream_idle_timeout_ms?: number
}

export interface ModelServiceRuntimeOptions {
  readonly codex?: ModelServiceCodexOptions
}

/** Safe readback: fixed header values never enter the Manager. */
export interface ModelServiceRuntimeOptionsView {
  readonly codex?: Omit<ModelServiceCodexOptions, 'http_headers'>
}

export type ModelServiceProtocol =
  | 'anthropic-messages'
  | 'openai-responses'
  | 'openai-completions'
  | 'google-generative-ai'

export type ModelServiceRuntimeProtocols = Readonly<Partial<Record<'agy' | 'dsh', ModelServiceProtocol>>>

export interface ModelServiceView {
  readonly id: string
  readonly displayName: string
  readonly baseUrl: string
  readonly apiKeyEnv: string
  readonly protocols: readonly ModelServiceProtocol[]
  readonly runtimeProtocols?: ModelServiceRuntimeProtocols
  readonly codexModels: readonly string[]
  readonly claudeModels: readonly string[]
  /** Optional shared catalog and runtime-specific overrides. */
  readonly sharedModels?: readonly string[]
  readonly agyModels?: readonly string[]
  readonly dshModels?: readonly string[]
  readonly enabled: boolean
  readonly selectorBrand?: ProviderBrandChoice
  readonly icon?: BrandIconV1
  readonly runtimeOptions?: ModelServiceRuntimeOptionsView
  readonly httpHeaderNames?: readonly string[]
  /** Whether CordisX can supply the key: a stored environment entry or the launch environment has it. */
  readonly keyConfigured: boolean
  /** Non-secret configuration diagnostics such as self-looping endpoints or missing required env vars. */
  readonly validationIssues?: readonly {
    readonly code: 'self-loop-endpoint' | 'missing-environment-variable'
    readonly message: string
    readonly variable?: string
  }[]
}

export interface ModelServiceInput {
  readonly id: string
  readonly displayName: string
  readonly baseUrl: string
  readonly protocols: readonly ModelServiceProtocol[]
  /** Omitted preserves the existing choices; an empty object clears them. */
  readonly runtimeProtocols?: ModelServiceRuntimeProtocols
  readonly codexModels: readonly string[]
  readonly claudeModels: readonly string[]
  /** Omitted preserves the existing catalog; an empty array clears it. */
  readonly sharedModels?: readonly string[]
  readonly agyModels?: readonly string[]
  readonly dshModels?: readonly string[]
  readonly enabled: boolean
  /** Omitted preserves the existing brand override; null clears back to auto inference. */
  readonly selectorBrand?: ProviderBrandChoice | null
  /** Omitted preserves the existing custom icon; null clears it. */
  readonly icon?: BrandIconV1 | null
  /** Omitted preserves all options; null clears them; an object replaces non-header options. */
  readonly runtimeOptions?: ModelServiceRuntimeOptionsView | null
  /** Sparse write-only fixed-header edits. null removes one header; omitted preserves all. */
  readonly httpHeadersPatch?: Readonly<Record<string, string | null>>
  /** A new key to store; omitted keeps the current one. */
  readonly apiKey?: string
}

export type ModelServicesReadResult =
  | { readonly status: 'ok'; readonly revision: string; readonly services: readonly ModelServiceView[] }
  | { readonly status: 'rejected'; readonly code: 'unavailable' }

/** Signals the actual read/write authority implements credential-safe manager CAS. */
export const MODEL_SERVICE_SAFE_WRITE_CONTRACT = 'cordisx.model-service-safe-write/v1'

/** Wire marker only; the authenticated owner session supplies authority. */
export const STANDALONE_MODEL_SERVICES_MARKER = 'cordisx-standalone-model-services-v1'

export type ModelServicesSaveResult =
  | { readonly status: 'applied'; readonly applies: 'app-restart'; readonly revision: string }
  | { readonly status: 'unknown'; readonly code: 'result-unknown' }
  | {
    readonly status: 'rejected'
    readonly code: 'unavailable' | 'conflict' | 'invalid' | 'persist-failed'
    readonly message?: string
  }

export interface ModelServicesSaveRequest {
  readonly expectedRevision: string
  readonly services: readonly ModelServiceInput[]
}

export interface ProviderModelPreferences {
  readonly defaultModelId?: string
  readonly pinnedModelIds?: readonly string[]
  readonly favoriteModelIds?: readonly string[]
  readonly hiddenModelIds?: readonly string[]
}

export type ModelPreferencesMap = Readonly<Record<string, ProviderModelPreferences>>

export interface ModelPreferencesReadResult {
  readonly status: 'ok' | 'unavailable'
  readonly revision: number
  readonly preferences: ModelPreferencesMap
  readonly message?: string
}

export interface ModelPreferencesSaveRequest {
  readonly expectedRevision: number
  readonly providerId: string
  readonly preferences: ProviderModelPreferences
}

export interface ModelPreferencesSaveResult {
  readonly status: 'saved' | 'conflict' | 'invalid' | 'unavailable'
  readonly revision?: number
  readonly preferences?: ModelPreferencesMap
  readonly message?: string
}

export interface ModelServicesClient {
  readonly modelServicesAvailable: boolean
  /** False when this client can inspect the owner but cannot safely write its configuration. */
  readonly modelServicesWritable?: boolean
  modelServicesRead(): Promise<ModelServicesReadResult>
  modelServicesSave(request: ModelServicesSaveRequest): Promise<ModelServicesSaveResult>
  readonly modelPreferencesRead?: () => Promise<ModelPreferencesReadResult>
  readonly modelPreferencesSave?: (request: ModelPreferencesSaveRequest) => Promise<ModelPreferencesSaveResult>
}

/** The environment variable a declaration's key lives in, derived from its id. */
export function modelServiceKeyEnv(id: string): string {
  return `CORDISX_MODEL_SERVICE_${id.toUpperCase().replace(/[^A-Z0-9]+/gu, '_')}_KEY`
}
