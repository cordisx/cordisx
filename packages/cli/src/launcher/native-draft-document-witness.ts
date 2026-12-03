import type { CdpSession } from './cdp-session.js'
import type { NativeSubmissionRuntimeAuthority, NativeSubmissionScope } from './native-submission-controller.js'
import { record } from './native-submission-cdp-validation.js'
import { key } from './native-submission-cdp-state.js'

interface DraftOwner {
  readonly generation: string
  readonly session: CdpSession
  readonly disposed: boolean
}

/** A new-chat authorization must remain on the same owned native document. */
export function nativeDraftDocumentWitness(
  documents: ReadonlyMap<string, DraftOwner>,
  liveScope: (scope: NativeSubmissionScope) => Promise<NativeSubmissionScope | undefined>,
  isThreadIdle: (threadId: string) => Promise<boolean>,
): Pick<NativeSubmissionRuntimeAuthority, 'captureDraftDocument' | 'revalidateDraftDocument'> {
  return {
    async captureDraftDocument(scope) {
      if (scope.threadId !== undefined || scope.composerId === undefined) return undefined
      const live = await liveScope(scope)
      if (!live || key(live) !== key(scope)) return undefined
      const owner = documents.get(scope.targetId)!
      const response = await owner.session.send('Runtime.evaluate', {
        expression: 'performance.timeOrigin',
        returnByValue: true,
      })
      const timeOrigin = record(response.result)?.value
      const after = await liveScope(scope)
      return !response.exceptionDetails && typeof timeOrigin === 'number' && Number.isFinite(timeOrigin)
          && timeOrigin > 0 && after !== undefined && key(after) === key(scope)
        ? timeOrigin
        : undefined
    },
    async revalidateDraftDocument(scope, timeOrigin, requireIdle) {
      const check = async () => {
        const owner = documents.get(scope.targetId)
        if (!owner || owner.disposed || owner.generation !== scope.rendererGeneration || owner.session.isClosed()) {
          return false
        }
        const response = await owner.session.send('Runtime.evaluate', {
          expression: 'performance.timeOrigin',
          returnByValue: true,
        })
        return !response.exceptionDetails && record(response.result)?.value === timeOrigin
          && documents.get(scope.targetId) === owner && !owner.disposed && !owner.session.isClosed()
      }
      if (!await check()) return false
      if (!requireIdle || scope.threadId === undefined) return true
      return await isThreadIdle(scope.threadId) && await check()
    },
  }
}
