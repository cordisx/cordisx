import { nativeSubmissionScope } from './native-submission-scope.js'
import { nativeMainDocumentUrl } from '../native-main-document.js'
import { currentNativeComposerThreadId as currentThreadId } from './adapter/native-model-provider-seat.js'
import type { NativeProviderSelectionOwner } from './native-provider-selection-contracts.js'
import type { NativeMcpBridge } from './native-mcp-request-client.js'

/** Probe only the authorized native App page, never web or non-main windows. */
export function nativeModelProviderPage() {
  const page = globalThis as typeof globalThis & {
    readonly electronBridge?: NativeMcpBridge
    readonly codexWindowType?: unknown
    readonly document?: Document
    readonly location?: Location
  }
  if (
    page.codexWindowType !== 'electron' || !nativeMainDocumentUrl(page.location?.href ?? '')
    || page.document === undefined || typeof page.electronBridge?.sendMessageFromView !== 'function'
  ) return undefined
  return page
}

export function nativeModelProviderScope(
  owner: NativeProviderSelectionOwner,
  navigation: number,
  composerId: string | undefined,
  document: Document,
  composer: HTMLElement | undefined,
) {
  return nativeSubmissionScope(owner, navigation, composerId, currentThreadId(document, composer))
}

export function readNativeEditTurn(
  client: { request(method: string, params: any): Promise<unknown> },
  threadId: string,
) {
  return client.request('thread/turns/list', {
    threadId,
    limit: 1,
    sortDirection: 'desc',
    itemsView: 'full',
    itemSnapshot: 'latest',
  })
}
