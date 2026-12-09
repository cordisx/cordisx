import { nativeQueueAssociatedAnnotations } from '../../assets/launcher/native-queue-annotations.mjs'
import { nativeQueueExecutionFromRow } from '../../assets/launcher/native-queue-normalize.mjs'
import {
  nativeEnrichedText,
  nativeQueueContextDigest,
  nativeQueuePayloadDigest,
  nativeQueueTextDigest,
} from './native-queue-payload.js'

export interface NativeQueueBindInput {
  readonly threadId: string
  readonly queueId: string
  readonly text: unknown
  readonly context: unknown
  readonly metadata?: unknown
  readonly cwd?: unknown
  readonly options?: unknown
  readonly submissionOptions?: unknown
  readonly admission: string
  readonly previousTicket?: string
}

/** Bind the native row and, for Send now, prove the original queue association too. */
export async function prepareNativeQueueBinding(input: NativeQueueBindInput) {
  const context = input.context !== null && typeof input.context === 'object' && !Array.isArray(input.context)
    ? input.context as Record<string, unknown>
    : undefined
  const kind = context?.__cordisxQueueKind === 'queue' || context?.__cordisxQueueKind === 'steer'
    ? context.__cordisxQueueKind
    : undefined
  const hasExecution = kind === 'queue' && (input.cwd !== undefined || input.options !== undefined
    || input.submissionOptions !== undefined)
  const execution = hasExecution
    ? nativeQueueExecutionFromRow(input.cwd, context, input.options, input.submissionOptions)
    : undefined
  if (hasExecution && execution === undefined) return undefined
  const projectExecution = kind === 'steer' && typeof context?.localProjectId === 'string'
    ? nativeQueueExecutionFromRow(input.cwd, context, input.options, input.submissionOptions)
    : execution
  if (kind === 'steer' && typeof context?.localProjectId === 'string' && projectExecution === undefined) {
    return undefined
  }
  const annotations = nativeQueueAssociatedAnnotations(kind, context)
  if (annotations === null) return undefined
  const text = typeof input.text === 'string' ? input.text : undefined
  if (text === undefined || context === undefined) return undefined
  const enriched = nativeEnrichedText(text, context)
  if (enriched === undefined) return undefined
  if (text.length === 0 && enriched.text === text) return undefined
  const header = enriched.text === text ? undefined : enriched.text.slice(0, -text.length - 1)
  const enrichment = enriched.visualInput.length > 0
    ? JSON.stringify(['cordisx-queue-visual-v1', header, enriched.imagePaths, enriched.visualInput])
    : enriched.imagePaths.length > 0
    ? JSON.stringify(['cordisx-queue-local-images-v1', header, enriched.imagePaths])
    : header
  const [payloadDigest, textDigest, contextDigest] = await Promise.all([
    nativeQueuePayloadDigest(input.text, input.context, input.metadata, {
      boundExistingProject: projectExecution !== undefined && input.threadId.length > 0,
    }),
    nativeQueueTextDigest(input.text),
    nativeQueueContextDigest(context?.additionalContext, kind, execution, annotations, enrichment),
  ])
  if (!payloadDigest || !textDigest || !contextDigest) return undefined
  if (input.previousTicket === undefined) return { payloadDigest, textDigest, contextDigest }
  if (kind !== 'steer' || !/^[A-Za-z0-9_-]{43}$/u.test(input.previousTicket)) return undefined
  const originalExecution = nativeQueueExecutionFromRow(input.cwd, context, input.options, input.submissionOptions)
  if (originalExecution === undefined) return undefined
  const originalContextDigest = await nativeQueueContextDigest(
    context?.additionalContext,
    'queue',
    originalExecution,
    annotations,
    enrichment,
  )
  if (!originalContextDigest) return undefined
  return {
    payloadDigest,
    textDigest,
    contextDigest,
    previous: { ticket: input.previousTicket, contextDigest: originalContextDigest },
  }
}
