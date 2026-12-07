import { nativeQueueCanonicalContext } from './native-queue-normalize.mjs'

/** Exact image association for an existing local turn which inherits its thread settings. */
export function compactQueueImageProof(cwd, model, context, header, paths) {
  const additional = nativeQueueCanonicalContext(context, 'queue')
  if (
    !additional || typeof cwd !== 'string' || !cwd || typeof model !== 'string' || !model
    || typeof header !== 'string' || !header || !Array.isArray(paths) || paths.length === 0
  ) return undefined
  return JSON.stringify(['cordisx-queue-images-inherited/v1', cwd, model, additional, header, paths])
}
