import {
  nativeQueueCanonicalContext,
  nativeQueueCanonicalPayload,
  nativeQueueCombinedContext,
} from '../../assets/launcher/native-queue-normalize.mjs'
import { nativeQueueAnnotations } from '../../assets/launcher/native-queue-annotations.mjs'

// A new native context key needs an explicit review before it is permitted here:
// it could affect the eventual request even when the visible text is unchanged.
const emptyLists = new Set([
  'addedFiles',
  'appshotContexts',
  'attachmentOrder',
  'artifactFollowupAttributions',
  'commentAttachments',
  'fileAttachments',
  'imageAttachments',
  'imageCommentDrafts',
  'mcpAppModelContextAttachments',
  'pastedTextAttachments',
  'pullRequestChecks',
  'selectedTextAttachments',
  'sharedThreadAttributions',
  'chatGptConversationContexts',
  'uploadedFileAttachments',
])
const absentFields = new Set([
  'additionalDeveloperInstructions',
  'checkDiagnostics',
  'cloudThreadPrototype',
  'collaborationMode',
  'disabledPluginIds',
  'elicitationPluginIds',
  'existingWorkspaceRoot',
  'executorSkillPick',
  'firstTurnReasoningEffort',
  'ideContext',
  'inAppBrowserContext',
  'latexEditorContext',
  'libraryFileCreation',
  'localProjectId',
  'messageSubmissionSource',
  'messageThreadId',
  'openingPromptForHistory',
  'priorConversation',
  'pullRequestMergeConflict',
  'remoteProjectId',
  'threadGoalDraft',
  'workHomePolicyAcceptance',
  'worktreeEnvironmentConfigPath',
  'worktreePrompt',
  'worktreeRecovery',
  'worktreeStartingState',
])

/** The Desktop question card serializes its selected answers as one text item. */
function nativeQuestionReply(text: string): boolean {
  const open = '<send_user_message_question_reply>\n'
  const close = '\n</send_user_message_question_reply>'
  if (!text.startsWith(open) || !text.endsWith(close)) return false
  try {
    const parsed: unknown = JSON.parse(text.slice(open.length, -close.length))
    const answers = Array.isArray(parsed) ? parsed : [parsed]
    return answers.length > 0 && answers.length <= 128 && answers.every(answer => {
      if (answer === null || typeof answer !== 'object' || Array.isArray(answer)) return false
      const item = answer as Record<string, unknown>
      return Object.keys(item).sort().join(',') === 'answer,question,questionItemId'
        && typeof item.questionItemId === 'string' && item.questionItemId.length > 0
        && typeof item.question === 'string' && typeof item.answer === 'string'
    })
  } catch {
    return false
  }
}

/** Desktop represents a conversation mention in the message text and context. */
function nativeThreadReferences(text: string, value: unknown): boolean {
  if (value == null) return true
  if (!Array.isArray(value) || value.length > 128) return false
  return value.every(reference => {
    if (reference === null || typeof reference !== 'object' || Array.isArray(reference)) return false
    const item = reference as Record<string, unknown>
    if (Object.keys(item).sort().join(',') !== 'hostId,threadId') return false
    if (
      typeof item.hostId !== 'string' || item.hostId.length === 0 || item.hostId.length > 256
      || typeof item.threadId !== 'string' || item.threadId.length === 0 || item.threadId.length > 256
      || /[\u0000-\u001f\u007f]/u.test(item.hostId + item.threadId)
    ) return false
    try {
      const link = `](thread://${encodeURIComponent(item.threadId)}?hostId=${encodeURIComponent(item.hostId)})`
      return text.includes(link)
    } catch {
      return false
    }
  })
}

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

/** Bind the exact additional context on the final native row to its dispatch. */
export async function nativeQueueContextDigest(
  value: unknown,
  kind?: 'queue' | 'steer',
  execution?: string,
  annotations?: string,
): Promise<string | undefined> {
  const canonical = nativeQueueCanonicalContext(value, kind)
  if (canonical === undefined) return undefined
  try {
    const digest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(nativeQueueCombinedContext(canonical, execution, annotations)),
    )
    return Array.from(new Uint8Array(digest), item => item.toString(16).padStart(2, '0')).join('')
  } catch {
    return undefined
  }
}

/** Bind the user text while separately authorizing supported annotation context. */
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
  const annotations = nativeQueueAnnotations(context.responseTextAnnotations)
  const directAnnotation = context.__cordisxQueueKind === 'steer' && context.prompt === ''
    && context.turnTrigger === 'response_text_annotation' && context.preserveComposerDraft === true
    && typeof annotations === 'string' && (() => {
      const items: unknown = JSON.parse(annotations)
      return Array.isArray(items) && items.length === 1 && items[0]?.annotation === text
    })()
  if (context.prompt !== text && !directAnnotation) return undefined
  const nativeFollowUp = context.__cordisxQueueKind === 'queue' || context.__cordisxQueueKind === 'steer'
  const questionReply = context.__cordisxQueueKind === 'steer'
    && context.turnTrigger === 'send_user_message_async_question' && nativeQuestionReply(text)
  for (const [name, item] of Object.entries(context)) {
    if (name === 'prompt') continue
    if (name === 'threadReferences') {
      if (
        (item == null || Array.isArray(item) && item.length === 0)
        || nativeFollowUp && context.turnTrigger === 'composer' && nativeThreadReferences(text, item)
      ) continue
      return undefined
    }
    if (name === 'responseTextAnnotations') {
      const value = nativeQueueAnnotations(item)
      if (
        value === undefined || nativeFollowUp && typeof value === 'string'
      ) {
        continue
      }
      return undefined
    }
    if (name === '__cordisxQueueAdmission' && typeof item === 'string') continue
    if (name === '__cordisxQueueKind' && (item === 'queue' || item === 'steer')) continue
    if (
      name === 'additionalContext' && (item == null
        || nativeFollowUp
          && nativeQueueCanonicalContext(item, context.__cordisxQueueKind as 'queue' | 'steer') !== undefined)
    ) continue
    if (
      name === 'turnTrigger' && (item == null || nativeFollowUp && item === 'composer'
        || directAnnotation && item === 'response_text_annotation' || questionReply)
    ) {
      continue
    }
    if (name === 'preserveComposerDraft' && directAnnotation && item === true) continue
    if (
      name === 'collaborationMode' && (directAnnotation || questionReply) && item !== null && typeof item === 'object'
      && !Array.isArray(item)
    ) {
      const mode = item as Record<string, unknown>
      const settings = mode.settings
      if (
        Object.keys(mode).sort().join(',') === 'mode,settings' && mode.mode === 'default'
        && settings !== null && typeof settings === 'object' && !Array.isArray(settings)
      ) {
        const fields = settings as Record<string, unknown>
        if (
          Object.keys(fields).sort().join(',') === 'developer_instructions,model,reasoning_effort'
          && fields.developer_instructions == null && typeof fields.model === 'string' && fields.model.length > 0
          && typeof fields.reasoning_effort === 'string' && fields.reasoning_effort.length > 0
        ) continue
      }
      return undefined
    }
    if (name === 'inSpace' && (item == null || nativeFollowUp && item === false)) continue
    if (name === '__cordisxServiceTier' && (item == null || item === 'default')) continue
    if (
      name === 'workspaceRoots' && (item == null || nativeFollowUp
          && Array.isArray(item) && item.length <= 32
          && item.every(root => typeof root === 'string' && root.length > 0 && root.length <= 4096))
    ) continue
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
