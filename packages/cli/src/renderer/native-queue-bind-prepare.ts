import { nativeQueueAssociatedAnnotations } from '../../assets/launcher/native-queue-annotations.mjs'
import { nativeQueueExecutionFromRow } from '../../assets/launcher/native-queue-normalize.mjs'
import { compactRetryImageDigest } from './native-queue-image-retry.js'
import type { QueueBindDiagnostic } from './native-send-diagnostics.js'
import {
  nativeEnrichedText,
  nativeQueueContextDigest,
  nativeQueuePayloadDigest,
  nativeQueueTextDigest,
} from './native-queue-payload.js'

/** Bind the native remote-host image representation without retaining image data. */
async function inlineImageEnrichment(
  header: string | undefined,
  paths: readonly string[],
  context: Record<string, unknown>,
): Promise<string | undefined> {
  if (!header || !Array.isArray(context.imageAttachments)) return undefined
  const byPath = new Map<string, string>()
  for (const item of context.imageAttachments) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined
    const image = item as Record<string, unknown>
    if (typeof image.localPath !== 'string' || typeof image.src !== 'string' || !image.src.startsWith('data:image/')) {
      return undefined
    }
    if (byPath.has(image.localPath) && byPath.get(image.localPath) !== image.src) return undefined
    byPath.set(image.localPath, image.src)
  }
  const digests: string[] = []
  for (const path of paths) {
    const src = byPath.get(path)
    if (!src) return undefined
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(src))
    digests.push(Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join(''))
  }
  return JSON.stringify(['cordisx-queue-inline-images-v1', header, digests])
}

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
  readonly explicitRetry?: boolean
  readonly previousTicket?: string
}

/** Bind the native row and, for Send now, prove the original queue association too. */
export async function prepareNativeQueueBinding(input: NativeQueueBindInput, step?: QueueBindDiagnostic) {
  let metadataKeys: string[] = []
  try {
    const metadata = input.metadata !== null && typeof input.metadata === 'object' && !Array.isArray(input.metadata)
      ? input.metadata as Record<string, unknown>
      : undefined
    metadataKeys = Object.keys(metadata ?? {})
  } catch { /* Observation is optional. */ }
  const knownMetadata = new Set([
    'source',
    'client_type',
    'in_space',
    'codex_app_used_dictation',
    'browser_preview_history_requested',
  ])
  step?.('queue-bind-meta-preview', metadataKeys.includes('browser_preview_history_requested') ? 'ready' : 'failed')
  step?.('queue-bind-meta-source', metadataKeys.includes('source') ? 'ready' : 'failed')
  step?.('queue-bind-meta-other', metadataKeys.some(key => !knownMetadata.has(key)) ? 'ready' : 'failed')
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
  step?.('queue-bind-execution', hasExecution && execution === undefined ? 'failed' : 'ready')
  if (hasExecution && execution === undefined) return undefined
  const projectExecution = kind === 'steer' && typeof context?.localProjectId === 'string'
    ? nativeQueueExecutionFromRow(input.cwd, context, input.options, input.submissionOptions)
    : execution
  if (kind === 'steer' && typeof context?.localProjectId === 'string' && projectExecution === undefined) {
    return undefined
  }
  const annotations = nativeQueueAssociatedAnnotations(kind, context)
  step?.('queue-bind-annotations', annotations === null ? 'failed' : 'ready')
  if (annotations === null) return undefined
  const text = typeof input.text === 'string' ? input.text : undefined
  if (text === undefined || context === undefined) {
    step?.('queue-bind-context', 'failed')
    return undefined
  }
  // The native desktop builds image headers from the path basename, which can
  // differ from the attachment's display filename.
  const enriched = nativeEnrichedText(text, context, true)
  if (enriched === undefined || text.length === 0 && enriched.text === text && annotations === undefined) {
    step?.('queue-bind-context', 'failed')
    return undefined
  }
  step?.('queue-bind-context', 'ready')
  const header = enriched.text === text ? undefined : enriched.text.slice(0, -text.length - 1)
  let enrichment = enriched.visualInput.length > 0
    ? JSON.stringify(['cordisx-queue-visual-v1', header, enriched.imagePaths, enriched.visualInput])
    : enriched.imagePaths.length > 0
    ? JSON.stringify(['cordisx-queue-local-images-v1', header, enriched.imagePaths])
    : header
  const options = input.options !== null && typeof input.options === 'object' && !Array.isArray(input.options)
    ? input.options as Record<string, unknown>
    : undefined
  if (
    typeof options?.executionHostId === 'string' && options.executionHostId !== 'local' && enriched.imagePaths.length
  ) {
    if (enriched.visualInput.length) return undefined
    enrichment = await inlineImageEnrichment(header, enriched.imagePaths, context)
    if (!enrichment) return undefined
  }
  const [payloadDigest, textDigest, contextDigest] = await Promise.all([
    nativeQueuePayloadDigest(input.text, input.context, input.metadata, {
      boundExistingProject: projectExecution !== undefined && input.threadId.length > 0,
    }),
    nativeQueueTextDigest(input.text),
    nativeQueueContextDigest(context?.additionalContext, kind, execution, annotations, enrichment),
  ])
  step?.('queue-bind-payload-digest', payloadDigest ? 'ready' : 'failed')
  step?.('queue-bind-text-digest', textDigest ? 'ready' : 'failed')
  step?.('queue-bind-context-digest', contextDigest ? 'ready' : 'failed')
  if (!payloadDigest || !textDigest || !contextDigest) return undefined
  if (input.previousTicket === undefined) {
    const compact = input.explicitRetry && kind === 'queue' && execution && annotations === undefined
      ? await compactRetryImageDigest(text, context, input.cwd, input.options)
      : undefined
    return { payloadDigest, textDigest, contextDigest, ...(compact ? { compactImage: compact } : {}) }
  }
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
