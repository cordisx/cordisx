import { MODEL_SERVICE_SAFE_WRITE_CONTRACT, STANDALONE_MODEL_SERVICES_MARKER } from '../model-service-contracts.js'
import { parseModelServicesSaveRequest } from '../launcher/model-service-store.js'
import { parseModelPreferencesSaveRequest } from '../launcher/model-preferences-store.js'
import type { ManagerRendererChannel, ManagerRendererChannelContext } from './manager-renderer-sessions.js'

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined

function raceReadAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('MODEL_SERVICES_ABORTED'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('MODEL_SERVICES_ABORTED'))
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/** The authenticated owner is the only source of model-service data and writes. */
export function createManagerRendererModelServicesChannel(input: {
  readonly profileId: string
  readonly generation: string
  readonly isCurrent: (context: ManagerRendererChannelContext) => boolean
  readonly call: (operation: string, request: unknown) => Promise<unknown>
}): ManagerRendererChannel {
  const seen = new WeakMap<AbortSignal, Set<string>>()
  const current = (context: ManagerRendererChannelContext) => {
    try {
      return !context.signal.aborted && context.profileId === input.profileId
        && context.ownerGeneration === input.generation && input.isCurrent(context)
    } catch {
      return false
    }
  }
  return {
    prepare(payload, context) {
      if (!current(context) || typeof payload !== 'string' || Buffer.byteLength(payload) > 256 * 1024) {
        throw new Error('MODEL_SERVICES_UNAVAILABLE')
      }
      const value: unknown = JSON.parse(payload)
      const item = record(value)
      if (!item) throw new Error('MODEL_SERVICES_INVALID')
      const op = item.operation
      const isRead = op === 'read' || op === 'preferences-read'
      const isWrite = op === 'save' || op === 'preferences-save'
      const keys = isRead
        ? ['version', 'token', 'requestId', 'operation']
        : isWrite
        ? ['version', 'token', 'requestId', 'operation', 'request']
        : []
      if (
        keys.length === 0 || Object.keys(item).length !== keys.length
        || Object.keys(item).some(key => !keys.includes(key))
        || item.version !== 1 || item.token !== STANDALONE_MODEL_SERVICES_MARKER
        || typeof item.requestId !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/u.test(item.requestId)
        || isWrite && context.admitted !== true
      ) throw new Error('MODEL_SERVICES_INVALID')
      const requestId = item.requestId
      const servicesRequest = op === 'save' ? parseModelServicesSaveRequest(item.request) : undefined
      const preferencesRequest = op === 'preferences-save' ? parseModelPreferencesSaveRequest(item.request) : undefined
      if (op === 'save' && !servicesRequest) throw new Error('MODEL_SERVICES_INVALID')
      if (op === 'preferences-save' && !preferencesRequest) throw new Error('MODEL_SERVICES_INVALID')
      return {
        mode: isWrite ? 'write' : 'read',
        dispatch: async () => {
          if (!current(context) || isWrite && context.admitted !== true) throw new Error('MODEL_SERVICES_UNAVAILABLE')
          const requests = seen.get(context.signal) ?? new Set<string>()
          if (requests.has(requestId) || requests.size >= 4096) throw new Error('MODEL_SERVICES_UNAVAILABLE')
          requests.add(requestId)
          seen.set(context.signal, requests)
          if (op === 'preferences-read') {
            const raw = record(await raceReadAbort(input.call('model-preferences:read', {}), context.signal))
            if (!current(context)) throw new Error('MODEL_SERVICES_UNAVAILABLE')
            if (
              (raw?.status === 'ok' || raw?.status === 'unavailable')
              && typeof raw.revision === 'number' && record(raw.preferences)
            ) {
              return { requestId, ok: true, value: raw }
            }
            return { requestId, ok: true, value: { status: 'unavailable', revision: 0, preferences: {} } }
          }
          if (op === 'preferences-save') {
            const raw = record(await input.call('model-preferences:save', preferencesRequest))
            if (!current(context)) throw new Error('MODEL_SERVICES_UNAVAILABLE')
            if (raw && ['saved', 'conflict', 'invalid', 'unavailable'].includes(String(raw.status))) {
              return { requestId, ok: true, value: raw }
            }
            return { requestId, ok: true, value: { status: 'unavailable' } }
          }
          const raw = isWrite
            ? await input.call('model-services:read', {})
            : await raceReadAbort(input.call('model-services:read', {}), context.signal)
          if (!current(context)) throw new Error('MODEL_SERVICES_UNAVAILABLE')
          const capability = record(raw)
          if (
            capability?.status !== 'ok' || capability.managerSafeWrite !== MODEL_SERVICE_SAFE_WRITE_CONTRACT
            || typeof capability.revision !== 'string' || !Array.isArray(capability.services)
          ) {
            return { requestId, ok: true, value: { status: 'rejected', code: 'unavailable' } }
          }
          if (!isWrite) {
            return {
              requestId,
              ok: true,
              value: { status: 'ok', revision: capability.revision, services: capability.services },
            }
          }
          const result = await input.call('model-services:save', servicesRequest)
          if (!current(context)) throw new Error('MODEL_SERVICES_UNAVAILABLE')
          const saved = record(result)
          if (saved?.status === 'applied' && saved.applies === 'app-restart' && typeof saved.revision === 'string') {
            return {
              requestId,
              ok: true,
              value: { status: 'applied', applies: 'app-restart', revision: saved.revision },
            }
          }
          // The existing store can report a persistence failure after the
          // atomic replacement. Fence the session and report an unknown write.
          if (saved?.status === 'rejected' && saved.code === 'persist-failed') {
            throw new Error('MODEL_SERVICES_RESULT_UNKNOWN')
          }
          if (saved?.status === 'rejected') {
            const code = ['conflict', 'invalid', 'unavailable'].includes(String(saved.code))
              ? saved.code
              : 'invalid'
            return { requestId, ok: true, value: { status: 'rejected', code } }
          }
          throw new Error('MODEL_SERVICES_RESULT_UNKNOWN')
        },
      }
    },
  }
}
