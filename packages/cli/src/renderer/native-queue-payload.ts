import { nativeQueueCanonicalPayload } from '../../assets/launcher/native-queue-normalize.mjs'

// Only a plain text row can currently be associated with a later native request.
// A new native context key needs an explicit review before it is permitted here:
// it could affect the eventual request even when the visible text is unchanged.
const emptyLists = new Set([
  'addedFiles',
  'artifactFollowupAttributions',
  'commentAttachments',
  'fileAttachments',
  'imageAttachments',
  'mcpAppModelContextAttachments',
  'pastedTextAttachments',
  'sharedThreadAttributions',
  'threadReferences',
])
const absentFields = new Set([
  'additionalContext',
  'executorSkillPick',
  'firstTurnReasoningEffort',
  'ideContext',
  'messageSubmissionSource',
  'messageThreadId',
  'openingPromptForHistory',
  'turnTrigger',
  'workHomePolicyAcceptance',
  'worktreeEnvironmentConfigPath',
  'worktreePrompt',
  'worktreeRecovery',
  'worktreeStartingState',
])

/** Bind a plain-text queue action before asynchronous native preparation. */
export async function nativeQueueTextDigest(text: unknown): Promise<string | undefined> {
  if (typeof text !== 'string' || text.length === 0 || text.length > 100_000) return undefined
  try {
    const canonical = JSON.stringify(['cordisx-queue-text-v1', text])
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical))
    return Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('')
  } catch {
    return undefined
  }
}

/** Return a digest only when no other context can change the model request. */
export async function nativeQueuePayloadDigest(
  text: unknown,
  value: unknown,
  metadata?: unknown,
): Promise<string | undefined> {
  if (
    typeof text !== 'string' || text.length === 0 || text.length > 100_000 || typeof value !== 'object'
    || value === null || Array.isArray(value)
  ) return undefined
  const context = value as Record<string, unknown>
  if (context.prompt !== text) return undefined
  for (const [name, item] of Object.entries(context)) {
    if (name === 'prompt') continue
    if (name === '__cordisxQueueAdmission' && typeof item === 'string') continue
    if (name === '__cordisxQueueKind' && (item === 'queue' || item === 'steer')) continue
    if (name === 'usedDictation' && (item === false || item == null)) continue
    if (emptyLists.has(name) && (item == null || Array.isArray(item) && item.length === 0)) continue
    if (absentFields.has(name) && item == null) continue
    return undefined
  }
  const canonical = nativeQueueCanonicalPayload(text, metadata)
  if (canonical === undefined) return undefined
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical))
  return Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('')
}
