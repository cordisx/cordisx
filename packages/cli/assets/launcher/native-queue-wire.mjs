import { createHash } from 'node:crypto'
import { nativeQueueAnnotatedPrefix, nativeQueueAnnotatedText } from './native-queue-annotations.mjs'
import {
  nativeQueueCanonicalContext,
  nativeQueueCanonicalPayload,
  nativeQueueCombinedContext,
  nativeQueueExecutionFromWire,
} from './native-queue-normalize.mjs'

export const queueMarker = 'cordisx.queue_intent'

/** Isolate the exact Desktop-generated prefix so it can be bound separately. */
function nativeEnrichedWire(value) {
  if (
    typeof value !== 'string' || !(value.startsWith('\n# Files mentioned by the user:\n')
      || value.startsWith('\n## Referenced chats with Codex:\n') || value.startsWith('\n# Browser comments:\n')
      || value.startsWith('\n# Selected text:\n'))
  ) return undefined
  const marker = '## My request:\n'
  const end = value.indexOf(marker)
  if (end < 0 || !value.endsWith('\n') || value.length > 512_000) return null
  const after = end + marker.length
  return { enrichment: value.slice(0, after), text: value.slice(after, -1) }
}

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
    || !Array.isArray(params.input) || params.input.length < 1 || params.input.length > 65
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
  const annotationPrefix = nativeQueueAnnotatedPrefix(item.text)
  if (annotationPrefix === null) throw new Error('Invalid queued annotations')
  const enriched = nativeEnrichedWire(annotationPrefix?.rest ?? item.text)
  if (enriched === null) throw new Error('Invalid queued context header')
  const imagePaths = []
  const inlineImages = []
  const visualInput = []
  for (const image of params.input.slice(1)) {
    if (enriched === undefined || !image || typeof image !== 'object' || Array.isArray(image)) {
      throw new Error('Unsupported queued image')
    }
    if (image.url != null && image.image_url != null && image.url !== image.image_url) {
      throw new Error('Conflicting queued image URLs')
    }
    if (
      (image.type === 'localImage' || image.type === 'local_image') && visualInput.length === 0 && !inlineImages.length
      && Object.keys(image).sort().join(',') === 'path,type'
      && typeof image.path === 'string' && image.path && image.path.length <= 4096
      && !/[\u0000-\u001f\u007f]/u.test(image.path)
    ) imagePaths.push(image.path)
    else if (
      image.type === 'image' && visualInput.length === 0 && imagePaths.length === 0
      && typeof (image.url ?? image.image_url) === 'string' && (image.url ?? image.image_url).startsWith('data:image/')
      && (image.url ?? image.image_url).length <= 80_000_000
    ) inlineImages.push(image.url ?? image.image_url)
    else if (
      image.type === 'text' && visualInput.length < 32 && visualInput.length % 2 === 0
      && inlineImages.length === 0
      && Object.keys(image).every(key => ['type', 'text', 'text_elements'].includes(key))
      && typeof image.text === 'string' && image.text.length <= 20_000
      && (image.text_elements == null || Array.isArray(image.text_elements) && image.text_elements.length === 0)
    ) {
      visualInput.push({ type: 'text', text: image.text })
    } else if (
      image.type === 'image' && visualInput.length < 32 && visualInput.length % 2 === 1
      && (Object.keys(image).sort().join(',') === 'image_url,type'
        || Object.keys(image).sort().join(',') === 'type,url')
      && typeof (image.url ?? image.image_url) === 'string' && (image.url ?? image.image_url).startsWith('data:image/')
      && (image.url ?? image.image_url).length <= 20_000_000
    ) visualInput.push({ type: 'image', image_url: image.url ?? image.image_url })
    else throw new Error('Unsupported queued image')
  }
  if (visualInput.length % 2 !== 0) throw new Error('Incomplete queued visual comment')
  const enrichment = inlineImages.length > 0
    ? JSON.stringify([
      'cordisx-queue-inline-images-v1',
      enriched.enrichment,
      inlineImages.map(value => createHash('sha256').update(value).digest('hex')),
    ])
    : visualInput.length > 0
    ? JSON.stringify(['cordisx-queue-visual-v1', enriched.enrichment, imagePaths, visualInput])
    : imagePaths.length > 0
    ? JSON.stringify(['cordisx-queue-local-images-v1', enriched.enrichment, imagePaths])
    : enriched?.enrichment
  const annotated = enriched === undefined ? nativeQueueAnnotatedText(item.text, kind === 'steer') : undefined
  if (annotated === null) throw new Error('Invalid queued annotations')
  const payloadText = enriched?.text ?? annotated?.text ?? item.text
  if (!payloadText && enriched === undefined && annotated === undefined) throw new Error('Invalid queued payload')
  const canonical = nativeQueueCanonicalPayload(payloadText, cleanMetadata)
  const directCanonical = annotated?.directText === undefined
    ? undefined
    : nativeQueueCanonicalPayload(annotated.directText, cleanMetadata)
  const canonicalContext = nativeQueueCanonicalContext(params.additionalContext, kind)
  if (
    canonical === undefined || annotated?.directText !== undefined && directCanonical === undefined
    || canonicalContext === undefined
  ) throw new Error('Invalid queued payload')
  const execution = kind === 'queue' ? nativeQueueExecutionFromWire(params) : undefined
  if (kind === 'queue' && Array.isArray(params.environments) && params.environments.length > 0 && !execution) {
    throw new Error('Unsupported queued execution')
  }
  // Some Desktop builders append one LF after the queued row text. The
  // authority may accept that representation only when removing precisely one
  // LF yields the original authorized payload; the forwarded text is restored.
  const withoutFinalNewline = annotated === undefined && enriched === undefined && item.text.endsWith('\n')
      && item.text.length > 1
    ? nativeQueueCanonicalPayload(item.text.slice(0, -1), cleanMetadata)
    : undefined
  return {
    marked: true,
    kind,
    ...(kind === 'steer' ? { expectedTurnId: params.expectedTurnId } : {}),
    token,
    threadId: params.threadId,
    queueId: params.clientUserMessageId,
    ...(imagePaths.length > 0 || inlineImages.length > 0 || visualInput.length > 0 ? { hasImage: true } : {}),
    ...(inlineImages.length > 0
      ? {
        inlineInputDigest: createHash('sha256').update(JSON.stringify(params.input.slice(1))).digest('hex'),
      }
      : {}),
    ...(kind === 'queue' && enriched && imagePaths.length && !visualInput.length && !annotationPrefix
      ? { localImages: { paths: imagePaths, header: enriched.enrichment } }
      : {}),
    ...(kind === 'queue' && execution === undefined
      ? {
        compactContext: {
          canonicalContext,
          annotations: annotated?.annotations ?? annotationPrefix?.annotations,
          enrichment,
        },
      }
      : {}),
    hasExecution: execution !== undefined,
    payloadDigest: createHash('sha256').update(canonical).digest('hex'),
    ...(directCanonical === undefined ? {} : {
      directPayloadDigest: createHash('sha256').update(directCanonical).digest('hex'),
    }),
    ...(withoutFinalNewline === undefined ? {} : {
      newlinePayloadDigest: createHash('sha256').update(withoutFinalNewline).digest('hex'),
    }),
    contextDigest: createHash('sha256')
      .update(nativeQueueCombinedContext(
        canonicalContext,
        execution,
        annotated?.annotations ?? annotationPrefix?.annotations,
        enrichment,
      ))
      .digest('hex'),
    cleanMetadata,
  }
}

/** Native overrides not established by the queued user action stay unavailable. */
export function validNativeQueueTurn(message, providerModel, compactImage = false, compactExecution = false) {
  const params = message?.params
  if (
    !params || typeof params !== 'object' || Array.isArray(params) || typeof providerModel !== 'string'
    || !['turn/start', 'turn/steer'].includes(message?.method)
  ) return false
  const steer = message.method === 'turn/steer'
  if (steer && (typeof params.expectedTurnId !== 'string' || !params.expectedTurnId)) return false
  const execution = !steer ? nativeQueueExecutionFromWire(params) : undefined
  const hasBoundExecution = execution !== undefined || compactExecution && !steer
  if (hasBoundExecution) {
    if (params.collaborationMode != null && params.effort != null) return false
    const wireModel = params.collaborationMode != null ? params.collaborationMode?.settings?.model : params.model
    if (wireModel !== providerModel) return false
  }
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
    if (hasBoundExecution) {
      if (
        key === 'collaborationMode' || key === 'permissions' || key === 'serviceTier'
        || execution !== undefined && key === 'environments'
        || compactExecution && !steer && key === 'runtimeWorkspaceRoots'
          && (value == null || Array.isArray(value) && value.length <= 32
              && value.every(root => typeof root === 'string' && root.length > 0 && root.length <= 4096))
      ) {
        continue
      }
      if (key === 'turnTrigger' && (value === 'composer' || value === 'composer_queue')) continue
      if (params.permissions === ':danger-full-access') {
        if (key === 'approvalPolicy' && value === 'never') continue
        if (key === 'approvalsReviewer' && value === 'user') continue
      }
      if (key === 'multiAgentMode' && value === 'explicitRequestOnly') continue
      if (
        (key === 'summary' || key === 'personality')
        && (value == null || typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/u.test(value))
      ) continue
      if (
        key === 'effort' && params.collaborationMode == null
        && (value == null || typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/u.test(value))
      ) continue
    }
    // A compact existing-thread turn carries presentation choices directly.
    // Its image association can only be issued for inherited execution settings.
    if (compactImage && !steer) {
      if (key === 'turnTrigger' && value === 'composer') continue
      if (key === 'multiAgentMode' && value === 'explicitRequestOnly') continue
      if ((key === 'summary' || key === 'personality') && typeof value === 'string') continue
      if (key === 'effort' && (value == null || typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/u.test(value))) {
        continue
      }
    }
    if (!steer && key === 'model' && (value == null || value === providerModel)) continue
    if (emptyArrays.has(key) && (value == null || Array.isArray(value) && value.length === 0)) continue
    if (absent.has(key) && value == null) continue
    return false
  }
  return true
}
