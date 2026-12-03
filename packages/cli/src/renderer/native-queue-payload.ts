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
  'threadReferences',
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
  if (context.prompt !== text) return undefined
  const nativeFollowUp = context.__cordisxQueueKind === 'queue' || context.__cordisxQueueKind === 'steer'
  for (const [name, item] of Object.entries(context)) {
    if (name === 'prompt') continue
    if (name === 'responseTextAnnotations') {
      const annotations = nativeQueueAnnotations(item)
      if (annotations === undefined || context.__cordisxQueueKind === 'queue' && typeof annotations === 'string') {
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
    if (name === 'turnTrigger' && (item == null || nativeFollowUp && item === 'composer')) {
      continue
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
