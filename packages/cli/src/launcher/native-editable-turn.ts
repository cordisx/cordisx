import type {
  NativeSubmissionRuntimeAuthority,
  NativeSubmissionScope,
} from './native-submission-controller-contracts.js'

/** Edit eligibility is separate from interrupted Resume admission. */
export const nativeEditableTurnStatuses = Object.freeze(['interrupted', 'completed', 'failed'] as const)

const validId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\0\r\n]/u.test(value)

export function nativeEditableTurnReader(control: {
  nativeRequest(method: 'thread/turns/list', params: Readonly<Record<string, unknown>>): Promise<unknown>
  isThreadIdle(threadId: string): Promise<boolean>
}) {
  return (id: string, turnId?: string) =>
    readNativeEditableTurn(id, control.nativeRequest.bind(control), control.isThreadIdle.bind(control), turnId)
}

export function scopedNativeEditableTurnReader(
  runtime: Pick<NativeSubmissionRuntimeAuthority, 'revalidate'>,
  read: ((id: string, turnId?: string) => Promise<string | undefined>) | undefined,
) {
  return async (scope: NativeSubmissionScope, turnId?: string): Promise<string | undefined> => {
    try {
      if (
        !validId(scope.threadId) || turnId !== undefined && !validId(turnId) || !read
        || !await runtime.revalidate(scope, true)
      ) return undefined
      const selected = await read(scope.threadId, turnId)
      return validId(selected) && (turnId === undefined || selected === turnId)
          && await runtime.revalidate(scope, true)
        ? selected
        : undefined
    } catch {
      return undefined
    }
  }
}

/** Metadata only: exact selected terminal turn, or latest when no id is supplied. */
export async function readNativeEditableTurn(
  threadId: string,
  request: (method: 'thread/turns/list', params: Readonly<Record<string, unknown>>) => Promise<unknown>,
  idle: (threadId: string) => Promise<boolean>,
  turnId?: string,
): Promise<string | undefined> {
  try {
    if (!validId(threadId) || turnId !== undefined && !validId(turnId)) return undefined
    const limit = turnId === undefined ? 1 : 100, maxPages = turnId === undefined ? 1 : 20
    const cursors = new Set<string>(), ids = new Set<string>()
    let cursor: string | undefined
    for (let index = 0; index < maxPages; index++) {
      if (!await idle(threadId)) return undefined
      const page = await request('thread/turns/list', {
        threadId,
        limit,
        sortDirection: 'desc',
        itemsView: 'notLoaded',
        itemSnapshot: 'latest',
        ...(cursor === undefined ? {} : { cursor }),
      }) as { data?: readonly { id?: unknown; status?: unknown }[]; nextCursor?: unknown } | undefined
      if (!Array.isArray(page?.data) || page.data.length > limit || !await idle(threadId)) return undefined
      for (const item of page.data) {
        if (!validId(item?.id) || ids.has(item.id)) return undefined
        ids.add(item.id)
      }
      const next = page.nextCursor
      if (
        next != null && (typeof next !== 'string' || !next || next.length > 16_384
          || /[\0\r\n]/u.test(next) || cursors.has(next) || !page.data.length)
      ) return undefined
      const turn = turnId === undefined ? page.data[0] : page.data.find(item => item.id === turnId)
      if (turn) return nativeEditableTurnStatuses.some(status => status === turn.status) ? turn.id as string : undefined
      if (typeof next !== 'string') return undefined
      cursors.add(next)
      cursor = next
    }
    return undefined
  } catch {
    return undefined
  }
}
