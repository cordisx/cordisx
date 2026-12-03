import { createHash } from 'node:crypto'
import { nativeQueueAnnotatedText } from './native-queue-annotations.mjs'
import {
  nativeQueueCanonicalContext,
  nativeQueueCanonicalPayload,
  nativeQueueCombinedContext,
  nativeQueueExecutionFromWire,
} from './native-queue-normalize.mjs'

export const queueMarker = 'cordisx.queue_intent'

/** A narrow first delivery; all unproved context stays fenced. */
export function inspectNativeQueueWire(message) {
  const params = message?.params
  const metadata = params?.responsesapiClientMetadata
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata) || !Object.hasOwn(metadata, queueMarker)) {
    return { marked: false }
  }
  const token = metadata[queueMarker]
  const kind = message.method === 'turn/steer' ? 'steer' : 'queue'
  if (
    !['turn/start', 'turn/steer'].includes(message.method) || typeof token !== 'string'
    || !/^[A-Za-z0-9_-]{43}$/u.test(token)
    || !['string', 'number'].includes(typeof message.id) || !params || typeof params !== 'object'
    || typeof params.threadId !== 'string' || !params.threadId || params.threadId.length > 512
    || typeof params.clientUserMessageId !== 'string' || !params.clientUserMessageId
    || params.clientUserMessageId.length > 512 || /[\0\r\n]/u.test(params.threadId + params.clientUserMessageId)
    || kind === 'steer' && (typeof params.expectedTurnId !== 'string' || !params.expectedTurnId
        || params.expectedTurnId.length > 512 || /[\0\r\n]/u.test(params.expectedTurnId))
    || !Array.isArray(params.input) || params.input.length !== 1
  ) throw new Error('Invalid queued turn')
  const item = params.input[0]
  if (
    !item || typeof item !== 'object' || Array.isArray(item) || item.type !== 'text'
    || Object.keys(item).some(key => !['type', 'text', 'text_elements'].includes(key))
    || item.text_elements != null && (!Array.isArray(item.text_elements) || item.text_elements.length > 0)
  ) throw new Error('Unsupported queued input')
  const cleanMetadata = { ...metadata }
  delete cleanMetadata[queueMarker]
  // Desktop adds its current workspace kind only while constructing the
  // native request, after the queued row has been authorized. Do not forward
  // a value that was not part of that authorization. Unknown forms still
  // reject the request rather than silently hiding unexpected context.
  if (Object.hasOwn(cleanMetadata, 'workspace_kind')) {
    if (!['project', 'projectless'].includes(cleanMetadata.workspace_kind)) throw new Error('Invalid queued workspace')
    delete cleanMetadata.workspace_kind
  }
  const annotated = kind === 'queue' ? nativeQueueAnnotatedText(item.text) : undefined
  if (annotated === null) throw new Error('Invalid queued annotations')
  const canonical = nativeQueueCanonicalPayload(annotated?.text ?? item.text, cleanMetadata)
  const canonicalContext = nativeQueueCanonicalContext(params.additionalContext, kind)
  if (canonical === undefined || canonicalContext === undefined) throw new Error('Invalid queued payload')
  const execution = kind === 'queue' ? nativeQueueExecutionFromWire(params) : undefined
  if (kind === 'queue' && Array.isArray(params.environments) && params.environments.length > 0 && !execution) {
    throw new Error('Unsupported queued execution')
  }
  // Some Desktop builders append one LF after the queued row text. The
  // authority may accept that representation only when removing precisely one
  // LF yields the original authorized payload; the forwarded text is restored.
  const withoutFinalNewline = annotated === undefined && item.text.endsWith('\n')
    ? nativeQueueCanonicalPayload(item.text.slice(0, -1), cleanMetadata)
    : undefined
  return {
    marked: true,
    kind,
    ...(kind === 'steer' ? { expectedTurnId: params.expectedTurnId } : {}),
    token,
    threadId: params.threadId,
    queueId: params.clientUserMessageId,
    payloadDigest: createHash('sha256').update(canonical).digest('hex'),
    ...(withoutFinalNewline === undefined ? {} : {
      newlinePayloadDigest: createHash('sha256').update(withoutFinalNewline).digest('hex'),
    }),
    contextDigest: createHash('sha256')
      .update(nativeQueueCombinedContext(canonicalContext, execution, annotated?.annotations)).digest('hex'),
    cleanMetadata,
  }
}

/** Native overrides not established by the queued user action stay unavailable. */
export function validNativeQueueTurn(message, providerModel) {
  const params = message?.params
  if (
    !params || typeof params !== 'object' || Array.isArray(params) || typeof providerModel !== 'string'
    || !['turn/start', 'turn/steer'].includes(message?.method)
  ) return false
  const steer = message.method === 'turn/steer'
  if (steer && (typeof params.expectedTurnId !== 'string' || !params.expectedTurnId)) return false
  const execution = !steer ? nativeQueueExecutionFromWire(params) : undefined
  if (execution !== undefined && params.collaborationMode.settings.model !== providerModel) return false
  const basic = new Set(['threadId', 'clientUserMessageId', 'input', 'responsesapiClientMetadata'])
  if (steer) basic.add('expectedTurnId')
  const emptyArrays = new Set(['additionalContext', 'disabledPluginIds', 'environments', 'runtimeWorkspaceRoots'])
  const absent = new Set([
    'approvalPolicy',
    'approvalsReviewer',
    'collaborationMode',
    'config',
    'cwd',
    'cyberAccessProgram',
    'effort',
    'multiAgentMode',
    'outputSchema',
    'parentTurnId',
    'permissions',
    'personality',
    'responsesapiClientMetadataPatch',
    'rootTurnId',
    'sandboxPolicy',
    'serviceTier',
    'serviceTierForTurn',
    'summary',
    'toolOutput',
    'turnTrigger',
  ])
  for (const [key, value] of Object.entries(params)) {
    if (basic.has(key)) continue
    if (key === 'additionalContext' && nativeQueueCanonicalContext(value, steer ? 'steer' : 'queue') !== undefined) {
      continue
    }
    if (execution !== undefined) {
      if (key === 'environments' || key === 'collaborationMode' || key === 'permissions') continue
      if (key === 'turnTrigger' && value === 'composer') continue
      if (key === 'approvalPolicy' && value === 'never') continue
      if (key === 'approvalsReviewer' && value === 'user') continue
      if (key === 'multiAgentMode' && value === 'explicitRequestOnly') continue
      if (key === 'summary' && value === 'detailed') continue
      if (key === 'personality' && value === 'pragmatic') continue
    }
    if (!steer && key === 'model' && (value == null || value === providerModel)) continue
    if (emptyArrays.has(key) && (value == null || Array.isArray(value) && value.length === 0)) continue
    if (absent.has(key) && value == null) continue
    return false
  }
  return true
}
