/** Host-owned draft attachment storage, scoped to the calling plugin and profile. */
export type CordisXDraftFileScope =
  | { readonly kind: 'new'; readonly draftId: string }
  | { readonly kind: 'session'; readonly session: { readonly providerId: string; readonly remoteSessionId: string } }
export interface CordisXDraftFileMetadata {
  readonly id: string
  readonly name: string
  readonly mediaType: 'text/plain' | 'image/png' | 'image/jpeg'
  readonly size: number
  readonly sha256: string
}
export type CordisXDraftFileResult<T> =
  | { readonly status: 'ok'; readonly value: T }
  | { readonly status: 'conflict'; readonly code: string }
  | { readonly status: 'unavailable'; readonly code: string }
  | { readonly status: 'unknown' }
export interface CordisXPlatformDraftFiles {
  readonly contract: 'cordisx.platform-draft-files/v1'
  readonly schemaVersion: 1
  list(
    input: { readonly scope: CordisXDraftFileScope },
  ): Promise<CordisXDraftFileResult<readonly CordisXDraftFileMetadata[]>>
  put(
    input: {
      readonly scope: CordisXDraftFileScope
      readonly file: CordisXDraftFileMetadata
      readonly bytes: Uint8Array
    },
  ): Promise<CordisXDraftFileResult<CordisXDraftFileMetadata>>
  read(
    input: { readonly scope: CordisXDraftFileScope; readonly id: string },
  ): Promise<CordisXDraftFileResult<{ readonly file: CordisXDraftFileMetadata; readonly bytes: Uint8Array }>>
  move(
    input: {
      readonly from: CordisXDraftFileScope
      readonly to: CordisXDraftFileScope
      readonly id: string
      readonly expectedSha256: string
    },
  ): Promise<CordisXDraftFileResult<CordisXDraftFileMetadata>>
  remove(
    input: { readonly scope: CordisXDraftFileScope; readonly id: string; readonly expectedSha256: string },
  ): Promise<CordisXDraftFileResult<null>>
}
