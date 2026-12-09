import {
  ATTACHMENT_MAX_FILE_BYTES,
  type CordisXAttachmentRemoveResult,
  type CordisXAttachmentUploadInput,
  type CordisXAttachmentUploadResult,
  type CordisXWorkspaceSearchEntriesInput,
  type CordisXWorkspaceSearchEntriesResult,
} from '../platform-attachments.js'

const UPLOAD_BINDING = '__cordisxPlatformAttachmentUploadV1'
const REMOVE_BINDING = '__cordisxPlatformAttachmentRemoveV1'
const WORKSPACE_SEARCH_BINDING = '__cordisxPlatformWorkspaceSearchV1'

type BindingWindow = Window & Record<string, unknown>

function toUploadBody(
  file: Blob | Uint8Array | ArrayBuffer,
): { readonly body: Blob | Uint8Array; readonly size: number } {
  if (typeof Blob !== 'undefined' && file instanceof Blob) {
    return { body: file, size: file.size }
  }
  if (file instanceof Uint8Array) {
    return { body: file, size: file.byteLength }
  }
  if (file instanceof ArrayBuffer) {
    const view = new Uint8Array(file)
    return { body: view, size: view.byteLength }
  }
  throw new Error('invalid-attachment-body')
}

/**
 * Install Host-private binary attachment staging and workspace search bindings on `window`.
 * Keeps the Manager session bearer token strictly inside Host closures while avoiding Base64 JSON RPC.
 */
export function installIndependentAttachmentBindings(input: {
  readonly window: Window
  readonly sessionToken: string
  readonly rendererAdmission?: Promise<boolean>
  readonly isClosed: () => boolean
  readonly onUnauthorized: () => void
}): () => void {
  const host = input.window as BindingWindow
  const active = new Set<AbortController>()

  const withRequest = async <T>(
    timeoutMs: number,
    unavailable: T,
    run: (signal: AbortSignal) => Promise<Response>,
    parse: (response: Response) => Promise<T>,
  ): Promise<T> => {
    if (input.isClosed()) return unavailable
    if (input.rendererAdmission !== undefined) {
      const admitted = await input.rendererAdmission.catch(() => false)
      if (!admitted || input.isClosed()) return unavailable
    }
    const controller = new AbortController()
    active.add(controller)
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await run(controller.signal)
      if (response.status === 401 && !input.isClosed()) {
        input.onUnauthorized()
        return unavailable
      }
      return await parse(response)
    } catch {
      return unavailable
    } finally {
      clearTimeout(timer)
      active.delete(controller)
    }
  }

  const upload = async (request: CordisXAttachmentUploadInput): Promise<CordisXAttachmentUploadResult> => {
    const unavailable: CordisXAttachmentUploadResult = {
      ok: false,
      error: 'Attachment upload is unavailable',
      code: 'unavailable',
    }
    if (!request || typeof request.name !== 'string' || !request.name.trim()) {
      return { ok: false, error: 'Attachment filename is required', code: 'invalid-request' }
    }
    let payload: { readonly body: Blob | Uint8Array; readonly size: number }
    try {
      payload = toUploadBody(request.file)
    } catch {
      return { ok: false, error: 'Attachment file data is invalid', code: 'invalid-request' }
    }
    if (payload.size > ATTACHMENT_MAX_FILE_BYTES) {
      return { ok: false, error: 'Attachment exceeds the 25 MiB per-file limit', code: 'file-too-large' }
    }
    return await withRequest(
      60_000,
      unavailable,
      async signal =>
        await input.window.fetch('/api/renderer/attachments/upload', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${input.sessionToken}`,
            'content-type': 'application/octet-stream',
            'x-cordisx-attachment-name': encodeURIComponent(request.name),
            ...(request.mediaType ? { 'x-cordisx-attachment-media-type': request.mediaType } : {}),
          },
          body: payload.body as BodyInit,
          cache: 'no-store',
          credentials: 'omit',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          signal,
        }),
      async response => {
        const parsed = await response.json().catch(() => undefined) as CordisXAttachmentUploadResult | undefined
        if (parsed && typeof parsed === 'object' && typeof parsed.ok === 'boolean') return parsed
        return unavailable
      },
    )
  }

  const remove = async (request: { readonly id: string }): Promise<CordisXAttachmentRemoveResult> => {
    const unavailable: CordisXAttachmentRemoveResult = {
      ok: false,
      error: 'Attachment removal is unavailable',
      code: 'unavailable',
    }
    if (!request || typeof request.id !== 'string' || !request.id) {
      return { ok: false, error: 'Attachment id is required', code: 'invalid-request' }
    }
    return await withRequest(
      10_000,
      unavailable,
      async signal =>
        await input.window.fetch('/api/renderer/attachments/remove', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${input.sessionToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ id: request.id }),
          cache: 'no-store',
          credentials: 'omit',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          signal,
        }),
      async response => {
        const parsed = await response.json().catch(() => undefined) as CordisXAttachmentRemoveResult | undefined
        if (parsed && typeof parsed === 'object' && typeof parsed.ok === 'boolean') return parsed
        return unavailable
      },
    )
  }

  const searchEntries = async (
    request: CordisXWorkspaceSearchEntriesInput,
  ): Promise<CordisXWorkspaceSearchEntriesResult> => {
    const unavailable: CordisXWorkspaceSearchEntriesResult = {
      ok: false,
      error: 'Workspace search is unavailable',
      code: 'unavailable',
    }
    if (!request || typeof request.cwd !== 'string' || !request.cwd.trim()) {
      return { ok: false, error: 'Workspace cwd is required', code: 'invalid-cwd' }
    }
    return await withRequest(
      10_000,
      unavailable,
      async signal =>
        await input.window.fetch('/api/renderer/workspace/entries', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${input.sessionToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            cwd: request.cwd,
            ...(request.query === undefined ? {} : { query: request.query }),
            ...(request.limit === undefined ? {} : { limit: request.limit }),
          }),
          cache: 'no-store',
          credentials: 'omit',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          signal,
        }),
      async response => {
        const parsed = await response.json().catch(() => undefined) as CordisXWorkspaceSearchEntriesResult | undefined
        if (parsed && typeof parsed === 'object' && typeof parsed.ok === 'boolean') return parsed
        return unavailable
      },
    )
  }

  host[UPLOAD_BINDING] = upload
  host[REMOVE_BINDING] = remove
  host[WORKSPACE_SEARCH_BINDING] = searchEntries

  return () => {
    for (const controller of active) controller.abort()
    active.clear()
    if (host[UPLOAD_BINDING] === upload) delete host[UPLOAD_BINDING]
    if (host[REMOVE_BINDING] === remove) delete host[REMOVE_BINDING]
    if (host[WORKSPACE_SEARCH_BINDING] === searchEntries) delete host[WORKSPACE_SEARCH_BINDING]
  }
}
