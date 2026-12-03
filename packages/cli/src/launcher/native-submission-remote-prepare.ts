import type { NativeProviderSelection } from '../renderer/native-provider-submission-policy.js'
import type {
  NativeSubmissionControllerOptions,
  NativeSubmissionScope,
} from './native-submission-controller-contracts.js'

/** Track remote preparation so disposal and scope changes can abort its existing request. */
export function createNativeRemotePrepare(
  preparations: Map<AbortController, NativeSubmissionScope>,
  disposed: () => boolean,
  prepare: NativeSubmissionControllerOptions['prepareRemoteProvider'],
) {
  return async (selection: NativeProviderSelection, scope: NativeSubmissionScope) => {
    const abort = new AbortController()
    preparations.set(abort, scope)
    try {
      if (disposed() || !prepare) throw new Error('Remote provider unavailable')
      return await prepare(selection, abort.signal)
    } finally {
      preparations.delete(abort)
    }
  }
}
