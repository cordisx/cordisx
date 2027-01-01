import type { IncomingMessage, ServerResponse } from 'node:http'
import { type LocalMultiRuntimeHistoryCatalog, UsageOverviewService } from '../local-history/index.js'
import { QuotaService } from '../quota/service.js'
import { RuntimeProfileError, RuntimeProfilesService } from '../quota/runtime-profiles-service.js'
import type { QuotaRuntimeId } from '../quota/types.js'
import { isAdminPrincipal, isGuestPrincipal, type ManagerPrincipal } from './manager-auth-principal.js'
import { managerWebBody as readBody, managerWebJson as json } from './manager-web-http.js'

export interface ManagerWebQuotaServices {
  readonly quotaService: QuotaService
  readonly runtimeProfilesService: RuntimeProfilesService
  readonly close: () => void
}

export interface ManagerWebTelemetryServices {
  readonly usageOverview: UsageOverviewService | undefined
  readonly quotaServices: ManagerWebQuotaServices | undefined
  readonly close: () => void
}

export function createManagerWebTelemetryServices(options: {
  readonly homeDir?: string | undefined
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  readonly localHistory?: LocalMultiRuntimeHistoryCatalog | undefined
  readonly usageOverview?: UsageOverviewService | undefined
  readonly quotaService?: QuotaService | undefined
  readonly runtimeProfilesService?: RuntimeProfilesService | undefined
}): ManagerWebTelemetryServices {
  const ownedUsageOverview = options.usageOverview
    ? undefined
    : new UsageOverviewService({
      ...(options.localHistory ? { localHistory: options.localHistory } : {}),
      ...(options.env ? { env: options.env } : {}),
      ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    })
  const usageOverview = options.usageOverview ?? ownedUsageOverview
  const quotaServices = createManagerWebQuotaServices(options)
  return {
    usageOverview,
    quotaServices,
    close: () => {
      ownedUsageOverview?.close()
      quotaServices?.close()
    },
  }
}

export function createManagerWebQuotaServices(options: {
  readonly homeDir?: string | undefined
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  readonly quotaService?: QuotaService | undefined
  readonly runtimeProfilesService?: RuntimeProfilesService | undefined
}): ManagerWebQuotaServices | undefined {
  if (!options.homeDir && !options.quotaService && !options.runtimeProfilesService) return undefined
  const ownedQuota = options.quotaService ? undefined : new QuotaService({
    homeDir: options.homeDir!,
    ...(options.env ? { env: options.env } : {}),
  })
  const quotaService = options.quotaService ?? ownedQuota!
  const ownedProfiles = options.runtimeProfilesService ? undefined : new RuntimeProfilesService({
    homeDir: options.homeDir ?? quotaService.homeDir,
    configPath: quotaService.configPath,
    ...(options.env ? { env: options.env } : {}),
    quotaService,
  })
  const runtimeProfilesService = options.runtimeProfilesService ?? ownedProfiles!
  return {
    quotaService,
    runtimeProfilesService,
    close: () => {
      ownedProfiles?.close()
    },
  }
}

const PROVIDER_QUOTA_PATH_RE = /^\/api\/model-services\/([^/]+)\/quota$/
const RUNTIME_PROFILE_PATH_RE = /^\/api\/runtime-profiles\/([^/]+)\/([^/]+)$/
const RUNTIME_PROFILE_DEFAULT_RE = /^\/api\/runtime-profiles\/([^/]+)\/([^/]+)\/default$/
const RUNTIME_PROFILE_LOGIN_RE = /^\/api\/runtime-profiles\/([^/]+)\/([^/]+)\/login$/

const ALLOWED_QUOTA_RUNTIMES: ReadonlySet<string> = new Set(['codex', 'claude-code', 'agy', 'dsh'])

function parseRefreshParam(url: URL): boolean | null {
  const raw = url.searchParams.get('refresh')
  if (raw === null || raw === '' || raw === '0' || raw === 'false') return false
  if (raw === '1' || raw === 'true') return true
  return null
}

function parseRuntimeParam(url: URL): QuotaRuntimeId | null | undefined {
  if (!url.searchParams.has('runtime')) return undefined
  const raw = url.searchParams.get('runtime')?.trim() ?? ''
  if (!ALLOWED_QUOTA_RUNTIMES.has(raw)) return null
  return raw as QuotaRuntimeId
}

function safeDecodeSegment(value: string): string | undefined {
  try {
    const decoded = decodeURIComponent(value)
    if (!decoded || decoded.includes('/') || decoded.includes('\0')) return undefined
    return decoded
  } catch {
    return undefined
  }
}

function replyProfileError(response: ServerResponse, error: unknown): void {
  if (error instanceof RuntimeProfileError) {
    json(response, error.status, { error: error.code, message: error.message })
    return
  }
  json(response, 500, { error: 'RUNTIME_PROFILE_OPERATION_FAILED' })
}

/**
 * Handle quota and multi-profile runtime account HTTP routes.
 * Guest principals are strictly rejected; mutations require model-management permission.
 */
export async function handleManagerWebQuotaRoutes(params: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly principal: ManagerPrincipal
  readonly canManageModels?: boolean
  readonly quotaServices: ManagerWebQuotaServices | undefined
  readonly activeSession: () => boolean
  readonly revoked: () => void
}): Promise<boolean> {
  const { request, response, url, principal, quotaServices, activeSession, revoked } = params
  const canManageModels = params.canManageModels ?? isAdminPrincipal(principal)
  const pathname = url.pathname

  const isQuotas = pathname === '/api/quotas'
  const isQuotaHistory = pathname === '/api/quotas/history'
  const providerMatch = PROVIDER_QUOTA_PATH_RE.exec(pathname)
  const isProfilesRoot = pathname === '/api/runtime-profiles'
  const profileMatch = RUNTIME_PROFILE_PATH_RE.exec(pathname)
  const defaultMatch = RUNTIME_PROFILE_DEFAULT_RE.exec(pathname)
  const loginMatch = RUNTIME_PROFILE_LOGIN_RE.exec(pathname)

  if (
    !isQuotas && !isQuotaHistory && !providerMatch && !isProfilesRoot && !profileMatch && !defaultMatch && !loginMatch
  ) {
    return false
  }

  if (isGuestPrincipal(principal)) {
    json(response, 403, { error: 'GUEST_FORBIDDEN' })
    return true
  }
  if (!quotaServices) {
    json(response, 503, { error: 'QUOTA_SERVICE_UNAVAILABLE' })
    return true
  }

  const { quotaService, runtimeProfilesService } = quotaServices

  if (isQuotas) {
    if (request.method !== 'GET') {
      json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      return true
    }
    const refresh = parseRefreshParam(url)
    if (refresh === null) {
      json(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    const snapshot = await quotaService.getSnapshot({ forceRefresh: refresh, allowStale: !refresh })
    if (!activeSession()) {
      revoked()
      return true
    }
    json(response, 200, snapshot)
    return true
  }

  if (isQuotaHistory) {
    if (request.method !== 'GET') {
      json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      return true
    }
    const entryId = url.searchParams.get('entryId')?.trim()
    if (!entryId || entryId.length > 160) {
      json(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    const points = await quotaService.getHistory(entryId)
    if (!activeSession()) {
      revoked()
      return true
    }
    json(response, 200, { entryId, points })
    return true
  }

  if (providerMatch) {
    if (request.method !== 'GET') {
      json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      return true
    }
    const providerId = safeDecodeSegment(providerMatch[1]!)
    const refresh = parseRefreshParam(url)
    if (!providerId || refresh === null) {
      json(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    const quota = await quotaService.getProviderQuota(providerId, { forceRefresh: refresh })
    if (!activeSession()) {
      revoked()
      return true
    }
    json(response, 200, quota)
    return true
  }

  if (isProfilesRoot) {
    if (request.method === 'GET') {
      const rawInclude = url.searchParams.get('includeQuotas')
      const includeQuotas = rawInclude === null || rawInclude === '' || rawInclude === '1' || rawInclude === 'true'
        ? true
        : rawInclude === '0' || rawInclude === 'false'
        ? false
        : null
      const refresh = parseRefreshParam(url)
      const runtime = parseRuntimeParam(url)
      if (includeQuotas === null || refresh === null || runtime === null) {
        json(response, 400, { error: 'INVALID_REQUEST' })
        return true
      }
      if (includeQuotas && refresh && !runtime) {
        await quotaService.getSnapshot({ forceRefresh: true })
      }
      const result = await runtimeProfilesService.listProfilesWithMeta({
        includeQuotas,
        allowStale: !refresh,
        ...(includeQuotas && refresh && runtime ? { runtime, forceRefresh: true } : {}),
      })
      if (!activeSession()) {
        revoked()
        return true
      }
      json(response, 200, result)
      return true
    }
    if (request.method === 'POST') {
      if (!canManageModels) {
        json(response, 403, { error: 'ADMIN_REQUIRED' })
        return true
      }
      let parsed: unknown
      try {
        parsed = await readBody(request)
      } catch {
        json(response, 400, { error: 'INVALID_JSON' })
        return true
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        json(response, 400, { error: 'INVALID_REQUEST' })
        return true
      }
      const body = parsed as Record<string, unknown>
      if (typeof body.id !== 'string' || typeof body.displayName !== 'string') {
        json(response, 400, { error: 'INVALID_REQUEST' })
        return true
      }
      try {
        const profile = await runtimeProfilesService.createProfile({
          ...(typeof body.runtime === 'string' ? { runtime: body.runtime } : {}),
          id: body.id,
          displayName: body.displayName,
          dataMode: body.dataMode,
        })
        if (!activeSession()) {
          revoked()
          return true
        }
        json(response, 201, { profile })
      } catch (error) {
        replyProfileError(response, error)
      }
      return true
    }
    json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
    return true
  }

  if (defaultMatch) {
    if (request.method !== 'POST') {
      json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      return true
    }
    if (!canManageModels) {
      json(response, 403, { error: 'ADMIN_REQUIRED' })
      return true
    }
    const runtime = safeDecodeSegment(defaultMatch[1]!)
    const profileId = safeDecodeSegment(defaultMatch[2]!)
    if (!runtime || !profileId) {
      json(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    try {
      const profile = await runtimeProfilesService.setDefaultProfile(runtime, profileId)
      if (!activeSession()) {
        revoked()
        return true
      }
      json(response, 200, { profile })
    } catch (error) {
      replyProfileError(response, error)
    }
    return true
  }

  if (loginMatch) {
    const runtime = safeDecodeSegment(loginMatch[1]!)
    const profileId = safeDecodeSegment(loginMatch[2]!)
    if (!runtime || !profileId) {
      json(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    if (request.method === 'GET') {
      try {
        const job = runtimeProfilesService.getProfileLoginStatus(runtime, profileId)
        if (!activeSession()) {
          revoked()
          return true
        }
        json(response, 200, { job })
      } catch (error) {
        replyProfileError(response, error)
      }
      return true
    }
    if (request.method === 'POST') {
      if (!canManageModels) {
        json(response, 403, { error: 'ADMIN_REQUIRED' })
        return true
      }
      try {
        const job = await runtimeProfilesService.startProfileLogin(runtime, profileId)
        if (!activeSession()) {
          revoked()
          return true
        }
        json(response, 200, { job })
      } catch (error) {
        replyProfileError(response, error)
      }
      return true
    }
    json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
    return true
  }

  if (profileMatch) {
    if (request.method !== 'DELETE') {
      json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      return true
    }
    if (!canManageModels) {
      json(response, 403, { error: 'ADMIN_REQUIRED' })
      return true
    }
    const runtime = safeDecodeSegment(profileMatch[1]!)
    const profileId = safeDecodeSegment(profileMatch[2]!)
    if (!runtime || !profileId) {
      json(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    try {
      await runtimeProfilesService.deleteProfile(runtime, profileId)
      if (!activeSession()) {
        revoked()
        return true
      }
      json(response, 200, { deleted: true, runtime, profileId })
    } catch (error) {
      replyProfileError(response, error)
    }
    return true
  }

  return false
}
