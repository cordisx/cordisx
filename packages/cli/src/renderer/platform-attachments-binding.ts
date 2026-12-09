import type {
  CordisXAttachmentRemoveResult,
  CordisXAttachmentUploadInput,
  CordisXAttachmentUploadResult,
  CordisXWorkspaceSearchEntriesInput,
  CordisXWorkspaceSearchEntriesResult,
} from '../platform-attachments.js'

declare global {
  var __cordisxPlatformAttachmentUploadV1:
    | ((input: CordisXAttachmentUploadInput) => Promise<CordisXAttachmentUploadResult>)
    | undefined
  var __cordisxPlatformAttachmentRemoveV1:
    | ((input: { readonly id: string }) => Promise<CordisXAttachmentRemoveResult>)
    | undefined
  var __cordisxPlatformWorkspaceSearchV1:
    | ((input: CordisXWorkspaceSearchEntriesInput) => Promise<CordisXWorkspaceSearchEntriesResult>)
    | undefined
}

/** Browser-side bridge for Host-owned binary attachment staging (`/api/renderer/attachments/*`). */
export class BrowserPlatformAttachmentsBridge {
  private closed = false

  private constructor(
    private readonly uploadFn: NonNullable<typeof globalThis.__cordisxPlatformAttachmentUploadV1>,
    private readonly removeFn: NonNullable<typeof globalThis.__cordisxPlatformAttachmentRemoveV1>,
  ) {}

  static connect(): BrowserPlatformAttachmentsBridge | undefined {
    const uploadFn = globalThis.__cordisxPlatformAttachmentUploadV1
    const removeFn = globalThis.__cordisxPlatformAttachmentRemoveV1
    return typeof uploadFn === 'function' && typeof removeFn === 'function'
      ? new BrowserPlatformAttachmentsBridge(uploadFn, removeFn)
      : undefined
  }

  async upload(input: CordisXAttachmentUploadInput): Promise<CordisXAttachmentUploadResult> {
    if (this.closed) {
      return { ok: false, error: 'Attachment bridge is closed', code: 'unavailable' }
    }
    return await this.uploadFn(input)
  }

  async remove(input: { readonly id: string }): Promise<CordisXAttachmentRemoveResult> {
    if (this.closed) {
      return { ok: false, error: 'Attachment bridge is closed', code: 'unavailable' }
    }
    return await this.removeFn(input)
  }

  dispose(): void {
    this.closed = true
  }
}

/** Browser-side bridge for Host-owned workspace file/folder search (`/api/renderer/workspace/entries`). */
export class BrowserPlatformWorkspaceBridge {
  private closed = false

  private constructor(
    private readonly searchFn: NonNullable<typeof globalThis.__cordisxPlatformWorkspaceSearchV1>,
  ) {}

  static connect(): BrowserPlatformWorkspaceBridge | undefined {
    const searchFn = globalThis.__cordisxPlatformWorkspaceSearchV1
    return typeof searchFn === 'function' ? new BrowserPlatformWorkspaceBridge(searchFn) : undefined
  }

  async searchEntries(input: CordisXWorkspaceSearchEntriesInput): Promise<CordisXWorkspaceSearchEntriesResult> {
    if (this.closed) {
      return { ok: false, error: 'Workspace bridge is closed', code: 'unavailable' }
    }
    return await this.searchFn(input)
  }

  dispose(): void {
    this.closed = true
  }
}
