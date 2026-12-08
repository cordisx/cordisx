import type {
  CordisXDraftFileMetadata,
  CordisXDraftFileResult,
  CordisXPlatformDraftFiles,
  CordisXPluginIdentity,
} from '../../contracts.js'
import type { RuntimeClosureScope } from '../runtime-closure-scope.js'

const unavailable = () => ({ status: 'unavailable' as const, code: 'owner-unavailable' })
function metadata(value: unknown): value is CordisXDraftFileMetadata {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const item = value as Partial<CordisXDraftFileMetadata>
  return typeof item.id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(item.id)
    && typeof item.name === 'string' && item.name.trim().length > 0 && [...item.name].length <= 128
    && !/[\/\\\u0000-\u001f\u007f-\u009f]/u.test(item.name) && item.name !== '.' && item.name !== '..'
    && (item.mediaType === 'text/plain' || item.mediaType === 'image/png' || item.mediaType === 'image/jpeg')
    && typeof item.size === 'number' && Number.isSafeInteger(item.size) && item.size > 0 && item.size <= 131_072
    && typeof item.sha256 === 'string' && /^[a-f0-9]{64}$/u.test(item.sha256)
}

/** A plugin-bound client; raw bytes remain in memory or the owner store, never diagnostics. */
export function runtimeOwnerDraftFiles(
  scope: RuntimeClosureScope,
  identity: CordisXPluginIdentity,
  signal: AbortSignal,
): CordisXPlatformDraftFiles | undefined {
  const broker = scope.ownerDocumentBroker()!
  const controller = scope.activeController()!(identity.id, identity.source)
  if (scope.metadata()!.hostKind !== 'standalone' || !broker.draftFilesAvailable() || !controller?.principalLive) {
    return undefined
  }
  const generation = scope.moduleGenerationOf()!(controller)
  if (!generation) return undefined
  const current = () =>
    !scope.disposed && !signal.aborted && controller.principalLive
    && scope.activeController()!(identity.id, identity.source) === controller
    && scope.moduleGenerationOf()!(controller) === generation
  const run = async (operation: string, input: Record<string, unknown>): Promise<CordisXDraftFileResult<unknown>> => {
    const write = operation !== 'list' && operation !== 'read'
    if (!current()) return unavailable()
    const result = await broker.runDraftFiles(identity, generation, {
      contract: 'cordisx.platform-draft-files/v1',
      schemaVersion: 1,
      operation,
      ...input,
    })
    if (!current()) return write ? { status: 'unknown' as const } : unavailable()
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      return write
        ? { status: 'unknown' as const }
        : unavailable()
    }
    const candidate = result as { status?: unknown; code?: unknown; value?: unknown }
    if (candidate.status === 'unknown') return { status: 'unknown' as const }
    if (candidate.status === 'conflict' && typeof candidate.code === 'string') {
      return { status: 'conflict', code: candidate.code }
    }
    if (candidate.status === 'unavailable' && typeof candidate.code === 'string') {
      return { status: 'unavailable', code: candidate.code }
    }
    if (candidate.status === 'ok' && Object.hasOwn(candidate, 'value')) {
      return { status: 'ok' as const, value: candidate.value }
    }
    return write ? { status: 'unknown' as const } : unavailable()
  }
  const api: CordisXPlatformDraftFiles = {
    contract: 'cordisx.platform-draft-files/v1',
    schemaVersion: 1,
    list: async input => {
      const result = await run('list', { scope: input.scope })
      if (result.status !== 'ok') return result
      if (
        !Array.isArray(result.value) || !result.value.every(metadata)
        || new Set(result.value.map(item => item.id)).size !== result.value.length
      ) return unavailable()
      return { status: 'ok', value: result.value }
    },
    put: async input => {
      if (!(input.bytes instanceof Uint8Array) || input.bytes.byteLength < 1 || input.bytes.byteLength > 131_072) {
        return { status: 'conflict', code: 'invalid-file' }
      }
      let data = ''
      const snapshot = Uint8Array.from(input.bytes)
      for (let offset = 0; offset < snapshot.length; offset += 8192) {
        data += String.fromCharCode(...snapshot.subarray(offset, offset + 8192))
      }
      const result = await run('put', { scope: input.scope, file: input.file, data: btoa(data) })
      if (result.status !== 'ok') return result
      if (
        !metadata(result.value) || result.value.id !== input.file.id || result.value.name !== input.file.name
        || result.value.mediaType !== input.file.mediaType || result.value.size !== input.file.size
        || result.value.sha256 !== input.file.sha256
      ) return { status: 'unknown' }
      return { status: 'ok', value: result.value }
    },
    read: async input => {
      const result = await run('read', { scope: input.scope, id: input.id })
      if (result.status !== 'ok') return result
      const value = result.value as { file?: Partial<CordisXDraftFileMetadata>; data?: unknown }
      if (
        !value || typeof value.data !== 'string' || value.data.length > 174_764
        || !metadata(value.file) || value.file.id !== input.id
      ) return unavailable()
      try {
        const raw = atob(value.data)
        if (raw.length !== value.file.size || btoa(raw) !== value.data) return unavailable()
        const bytes = Uint8Array.from(raw, char => char.charCodeAt(0))
        const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b =>
          b.toString(16).padStart(2, '0')
        ).join('')
        if (hash !== value.file.sha256 || !current()) return unavailable()
        return { status: 'ok', value: { file: value.file as CordisXDraftFileMetadata, bytes } }
      } catch {
        return unavailable()
      }
    },
    move: async input => {
      const result = await run('move', { ...input })
      if (result.status !== 'ok') return result
      return metadata(result.value) && result.value.id === input.id && result.value.sha256 === input.expectedSha256
        ? { status: 'ok', value: result.value }
        : { status: 'unknown' }
    },
    remove: async input => {
      const result = await run('remove', { ...input })
      if (result.status !== 'ok') return result
      return result.value === null ? { status: 'ok', value: null } : { status: 'unknown' }
    },
  }
  return Object.freeze(api)
}
