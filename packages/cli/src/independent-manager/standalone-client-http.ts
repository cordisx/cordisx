import type { ManagerRendererGraph } from './graph-stage-loader.js'
import type { createManagerRendererLifecycleClient } from './lifecycle-client.js'
import type { CordisXRuntimeHandle } from '../renderer/runtime-shared.js'
import { classifyHttpDisconnect, readHttpErrorCode, type TerminalDisconnectReason } from './reconnect-classifier.js'

const requestMilliseconds = 20_000
const bootMilliseconds = 60_000
const resumePendingLimit = 80
const resumePollMilliseconds = 250

export class ManagerSessionTransportError extends Error {}
export class ManagerReconnectRequiredError extends Error {}
export class ManagerEntryTransportError extends Error {}
export class ManagerEntryDeniedError extends Error {}
export class ManagerResumeTransportError extends Error {}
export class ManagerResumeExpiredError extends Error {}
export class ManagerOpenUnavailableError extends Error {}
export class ManagerOpenTransportError extends Error {}
export class ManagerBootstrapTransportError extends Error {}
export class ManagerTerminalDisconnectError extends Error {
  constructor(readonly reason: TerminalDisconnectReason) {
    super(`manager-terminal-disconnect:${reason}`)
  }
}

type Runtime = Parameters<typeof createManagerRendererLifecycleClient>[0]['runtime']

export function record(
  value: unknown,
  keys: readonly string[],
  optionalKeys: readonly string[] = [],
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('manager-response-invalid')
  const result = value as Record<string, unknown>
  const actualKeys = Object.keys(result)
  if (
    keys.some(key => !Object.hasOwn(result, key))
    || actualKeys.some(key => !keys.includes(key) && !optionalKeys.includes(key))
  ) {
    throw new Error('manager-response-invalid')
  }
  return result
}

export async function bounded<T>(
  work: Promise<T>,
  signal: AbortSignal,
  milliseconds: number,
  timeoutError?: Error,
): Promise<T> {
  if (signal.aborted) throw new Error('manager-session-revoked')
  return await new Promise<T>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
    }
    const abort = () => {
      cleanup()
      reject(new Error('manager-session-revoked'))
    }
    const timer = setTimeout(() => {
      cleanup()
      reject(timeoutError ?? new Error('manager-session-timeout'))
    }, milliseconds)
    signal.addEventListener('abort', abort, { once: true })
    work.then(value => {
      cleanup()
      resolve(value)
    }, error => {
      cleanup()
      reject(error)
    })
    if (signal.aborted) abort()
  })
}

export function verifyInitialGraphs(
  initialGraphs: readonly ManagerRendererGraph[],
  runtime: Runtime & Pick<CordisXRuntimeHandle, 'configuredPluginGraphGenerations'>,
  scope: { readonly profileId: string; readonly generation: string },
  isGuestReadOnly = false,
): void {
  if (isGuestReadOnly) return
  const active = runtime.activePluginGeneration()
  const epoch = runtime.pluginRegistryEpoch()
  if (
    !active || active.recordKind !== 'active' || active.profileId !== scope.profileId
    || active.runtimeGeneration !== scope.generation || !Array.isArray(active.plugins)
    || !Number.isSafeInteger(epoch) || epoch < 0
  ) throw new Error('manager-runtime-stale')
  const plugins = new Map(active.plugins.map(plugin => [plugin.id, plugin]))
  if (plugins.size !== active.plugins.length) throw new Error('manager-runtime-stale')
  const configured = runtime.configuredPluginGraphGenerations?.() ?? []
  if (!Array.isArray(configured) || configured.length > 256) throw new Error('manager-runtime-stale')
  const configuredById = new Map(configured.map(plugin => [plugin.pluginId, plugin]))
  if (
    configuredById.size !== configured.length
    || configured.some(plugin =>
      !plugin || typeof plugin.pluginId !== 'string'
      || typeof plugin.moduleGeneration !== 'string' || plugins.has(plugin.pluginId)
    )
    || configured.some(plugin =>
      !initialGraphs.some(graph =>
        graph.pluginId === plugin.pluginId && graph.moduleGeneration === plugin.moduleGeneration
      )
    )
  ) throw new Error('manager-runtime-stale')
  for (const graph of initialGraphs) {
    const plugin = plugins.get(graph.pluginId)
    const configuredPlugin = configuredById.get(graph.pluginId)
    if (plugin === undefined) {
      if (configuredPlugin?.moduleGeneration !== graph.moduleGeneration) throw new Error('manager-runtime-stale')
    } else if (!plugin.enabled || plugin.moduleGeneration !== graph.moduleGeneration) {
      throw new Error('manager-runtime-stale')
    }
  }
}

export function createStandalonePostClient(input: {
  readonly fetch: Window['fetch']
  readonly lifetimeSignal: AbortSignal
  readonly isClosed: () => boolean
  readonly getResumeId: () => string | undefined
}) {
  return async (
    path: string,
    body: unknown,
    token?: string,
    withCookies = false,
    allowPending = false,
  ): Promise<Record<string, unknown>> => {
    if (input.isClosed()) throw new Error('manager-session-revoked')
    const timeout = new AbortController()
    const deadline = path === '/api/renderer/bootstrap'
        || (path === '/api/renderer/open' && typeof body === 'object' && body !== null && 'bootstrap' in body)
      ? bootMilliseconds
      : requestMilliseconds
    const timer = setTimeout(() => timeout.abort(), deadline)
    try {
      const transportFailure = (error: unknown): never => {
        if (!input.isClosed() && !input.lifetimeSignal.aborted) {
          if (path === '/api/renderer/session') {
            throw new ManagerSessionTransportError('manager-session-transport', { cause: error })
          }
          if (path === '/api/session') {
            throw new ManagerEntryTransportError('manager-entry-transport', { cause: error })
          }
          if (path === '/api/renderer/open') {
            throw new ManagerOpenTransportError('manager-open-transport', { cause: error })
          }
          if (path === '/api/renderer/bootstrap') {
            throw new ManagerBootstrapTransportError('manager-bootstrap-transport', { cause: error })
          }
          if (path.startsWith('/api/session/resume/')) {
            throw new ManagerResumeTransportError('manager-resume-transport', { cause: error })
          }
        }
        throw error
      }
      const resumeId = input.getResumeId()
      const response = await input.fetch(path, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
          ...(path === '/api/renderer/session' && resumeId !== undefined
            ? { 'x-cordisx-resume-id': resumeId }
            : {}),
        },
        body: JSON.stringify(body),
        cache: 'no-store',
        credentials: withCookies ? 'same-origin' : 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: AbortSignal.any([input.lifetimeSignal, timeout.signal]),
      }).catch(transportFailure)
      if (
        [502, 503, 504].includes(response.status)
        && (path === '/api/renderer/session' || path.startsWith('/api/session/resume/'))
      ) transportFailure(new Error('manager-upstream-unavailable'))
      const openUnavailable = path === '/api/renderer/open' && response.status === 503
      const reconnectRequired = path === '/api/renderer/session' && response.status === 409
      if (response.status === 401 || response.status === 410 || response.status === 403) {
        const errorCode = await readHttpErrorCode(response)
        if (path === '/api/session' && response.status === 403 && errorCode === 'DIRECT_SESSION_FORBIDDEN') {
          throw new ManagerEntryDeniedError()
        }
        const classified = classifyHttpDisconnect(response.status, errorCode)
        if (classified.kind === 'terminal') {
          throw new ManagerTerminalDisconnectError(classified.reason)
        }
        if (path === '/api/session' && response.status === 401) throw new ManagerEntryDeniedError()
        if (path.startsWith('/api/session/resume/') && response.status === 401 && errorCode === 'RESUME_EXPIRED') {
          throw new ManagerResumeExpiredError()
        }
      }
      if (
        (!response.ok && !(allowPending && response.status === 409) && !openUnavailable && !reconnectRequired)
        || input.isClosed() || timeout.signal.aborted
      ) {
        throw new Error('manager-session-unavailable')
      }
      const text = await response.text().catch(error => {
        if (path === '/api/renderer/open' && !response.ok) throw error
        return transportFailure(error)
      })
      if (text.length > 1_048_576 || input.isClosed() || timeout.signal.aborted) {
        throw new Error('manager-response-invalid')
      }
      const value: unknown = JSON.parse(text)
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('manager-response-invalid')
      if (openUnavailable) {
        if (Object.keys(value).length === 1 && (value as Record<string, unknown>).error === 'RENDERER_UNAVAILABLE') {
          throw new ManagerOpenUnavailableError('manager-open-unavailable')
        }
        throw new Error('manager-session-unavailable')
      }
      if (reconnectRequired) {
        if (Object.keys(value).length === 1 && (value as Record<string, unknown>).error === 'RECONNECT_REQUIRED') {
          throw new ManagerReconnectRequiredError('manager-reconnect-required')
        }
        throw new Error('manager-session-unavailable')
      }
      return value as Record<string, unknown>
    } finally {
      clearTimeout(timer)
    }
  }
}

export function createStandaloneSessionHttpHelpers(input: {
  readonly fetch: Window['fetch']
  readonly lifetimeSignal: AbortSignal
  readonly post: ReturnType<typeof createStandalonePostClient>
}) {
  const exchangeEntry = async (token: string, attempt: string | undefined): Promise<Record<string, unknown>> => {
    const body = { token, resume: true, ...(attempt ? { attempt } : {}) }
    try {
      return await input.post('/api/session', body, undefined, true)
    } catch (error) {
      if (attempt === undefined || !(error instanceof ManagerEntryTransportError)) throw error
      await bounded(new Promise(resolve => setTimeout(resolve, 100)), input.lifetimeSignal, 1_000)
      return await input.post('/api/session', body, undefined, true)
    }
  }
  const resumeSession = async (id: string, attempt: string | undefined): Promise<Record<string, unknown>> => {
    let retriedTransport = false
    let pending = 0
    while (pending < resumePendingLimit) {
      let result: Record<string, unknown>
      try {
        result = await input.post(
          `/api/session/resume/${id}`,
          attempt === undefined ? {} : { attempt },
          undefined,
          true,
          true,
        )
      } catch (error) {
        if (retriedTransport || attempt === undefined || !(error instanceof ManagerResumeTransportError)) throw error
        retriedTransport = true
        await bounded(new Promise(resolve => setTimeout(resolve, 100)), input.lifetimeSignal, 1_000)
        continue
      }
      if (result.error !== 'RESUME_PENDING' || Object.keys(result).length !== 1) return result
      pending++
      if (pending < resumePendingLimit) {
        await bounded(new Promise(resolve => setTimeout(resolve, resumePollMilliseconds)), input.lifetimeSignal, 1_000)
      }
    }
    throw new Error('manager-resume-unavailable')
  }
  const revokeServer = async (token: string, preserveResume: boolean) => {
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), 3_000)
    try {
      await input.fetch('/api/renderer/close', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(preserveResume ? { preserveResume: true } : {}),
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        keepalive: true,
        signal: abort.signal,
      })
    } catch {
      /* server authority also expires on disconnect */
    } finally {
      clearTimeout(timer)
    }
  }
  return { exchangeEntry, resumeSession, revokeServer }
}
