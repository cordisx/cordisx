import { nativeQueueCanonicalContext } from './native-queue-normalize.mjs'

const EFFORT = /^[a-zA-Z0-9_-]{1,64}$/u

/** Exact image association for an existing local turn which inherits its thread settings. */
export function compactQueueImageProof(cwd, model, context, header, paths, effort = null) {
  const additional = nativeQueueCanonicalContext(context, 'queue')
  if (
    !additional || typeof cwd !== 'string' || !cwd || typeof model !== 'string' || !model
    || typeof header !== 'string' || !header || !Array.isArray(paths) || paths.length === 0
    || effort != null && (typeof effort !== 'string' || !EFFORT.test(effort))
  ) return undefined
  return effort == null
    ? JSON.stringify(['cordisx-queue-images-inherited/v1', cwd, model, additional, header, paths])
    : JSON.stringify(['cordisx-queue-images-inherited/v2', cwd, model, additional, header, paths, effort])
}
