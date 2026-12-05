/** Read metadata only: Resume must refer to the latest interrupted turn of an idle thread. */
import type {
  NativeSubmissionRuntimeAuthority,
  NativeSubmissionScope,
} from './native-submission-controller-contracts.js'

export function nativeInterruptedTurnReader(control: {
  nativeRequest(method: 'thread/turns/list', params: Readonly<Record<string, unknown>>): Promise<unknown>
  isThreadIdle(threadId: string): Promise<boolean>
}) {
  return (id: string) =>
    readNativeInterruptedTurn(id, control.nativeRequest.bind(control), control.isThreadIdle.bind(control))
}

export function scopedNativeInterruptedTurnReader(
  runtime: Pick<NativeSubmissionRuntimeAuthority, 'revalidate'>,
  read: ((id: string) => Promise<string | undefined>) | undefined,
) {
  return async (scope: NativeSubmissionScope): Promise<string | undefined> => {
    if (!scope.threadId || !read || !await runtime.revalidate(scope, true)) return undefined
    try {
      const turnId = await read(scope.threadId)
      return typeof turnId === 'string' && turnId.length > 0 && turnId.length <= 512
          && !/[\0\r\n]/u.test(turnId) && await runtime.revalidate(scope, true)
        ? turnId
        : undefined
    } catch {
      return undefined
    }
  }
}

export async function readNativeInterruptedTurn(
  threadId: string,
  request: (method: 'thread/turns/list', params: Readonly<Record<string, unknown>>) => Promise<unknown>,
  idle: (threadId: string) => Promise<boolean>,
): Promise<string | undefined> {
  try {
    if (!await idle(threadId)) return undefined
    const page = await request('thread/turns/list', {
      threadId,
      limit: 1,
      sortDirection: 'desc',
      itemsView: 'notLoaded',
      itemSnapshot: 'latest',
    }) as { data?: readonly { id?: unknown; status?: unknown }[] } | undefined
    const turn = Array.isArray(page?.data) && page.data.length === 1 ? page.data[0] : undefined
    return turn?.status === 'interrupted' && typeof turn.id === 'string' && turn.id.length > 0
        && turn.id.length <= 512 && !/[\0\r\n]/u.test(turn.id) && await idle(threadId)
      ? turn.id
      : undefined
  } catch {
    return undefined
  }
}
