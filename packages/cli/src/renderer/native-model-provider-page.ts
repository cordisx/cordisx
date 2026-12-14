import { nativeSubmissionScope } from './native-submission-scope.js'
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
    page.codexWindowType !== 'electron' || page.location?.href !== 'app://-/index.html'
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

export async function readNativeEditTurn(
  client: { request(method: string, params: any): Promise<unknown> },
  threadId: string,
  turnId?: string,
  metadataOnly = false,
) {
  if (
    turnId !== undefined
    && (!turnId || turnId.length > 512 || [0, 10, 13].some(c => turnId.includes(String.fromCharCode(c))))
  ) return undefined
  let cursor: string | undefined
  const seen = new Set<string>(), turns = new Set<string>()
  for (let count = 0; count < 20; count++) {
    const page = await client.request('thread/turns/list', {
      threadId,
      limit: turnId === undefined ? 1 : 100,
      sortDirection: 'desc',
      itemsView: metadataOnly ? 'notLoaded' : 'full',
      itemSnapshot: 'latest',
      ...(cursor ? { cursor } : {}),
    }) as { data?: { id?: unknown }[]; nextCursor?: unknown } | undefined
    if (!Array.isArray(page?.data) || page.data.length > (turnId === undefined ? 1 : 100)) return undefined
    for (const turn of page.data) {
      if (!turn || typeof turn.id !== 'string' || !turn.id || turn.id.length > 512 || turns.has(turn.id)) {
        return undefined
      }
      turns.add(turn.id)
    }
    const found = turnId === undefined ? page.data[0] : page.data.find(turn => turn.id === turnId)
    if (found) return { data: [found] }
    if (turnId === undefined || !page.nextCursor) return undefined
    if (typeof page.nextCursor !== 'string' || page.nextCursor.length > 4096 || seen.has(page.nextCursor)) {
      return undefined
    }
    cursor = page.nextCursor
    seen.add(cursor)
  }
  return undefined
}
