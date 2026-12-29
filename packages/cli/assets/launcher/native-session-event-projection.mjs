const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {}
const SESSION_EVENTS = new Set([
  'thread/started',
  'thread/status/changed',
  'thread/readState/changed',
  'thread/archived',
  'thread/deleted',
  'thread/unarchived',
  'thread/reverted',
  'thread/name/updated',
  'thread/section/changed',
  'thread/goal/updated',
  'thread/goal/cleared',
  'thread/project/updated',
  'thread/environment/connected',
  'thread/environment/disconnected',
  'thread/tokenUsage/updated',
  'thread/compacted',
  'thread/closed',
  'thread/settings/updated',
  'turn/started',
  'turn/completed',
  'turn/failed',
  'turn/diff/updated',
  'turn/plan/updated',
  'item/started',
  'item/updated',
  'item/completed',
  'item/agentMessage/delta',
  'item/commandExecution/inputDelta',
  'item/commandExecution/outputDelta',
  'item/fileChange/inputDelta',
  'item/fileChange/outputDelta',
  'item/plan/delta',
  'item/mcpToolCall/progress',
  'item/fileChange/patchUpdated',
  'item/reasoning/summaryTextDelta',
  'item/reasoning/textDelta',
  'item/reasoning/summaryPartAdded',
  'item/autoApprovalReview/started',
  'item/autoApprovalReview/completed',
  'error',
])
const DYNAMIC_SESSION_DELTA_RE = /^item\/(?:reasoning\/.*delta|[^/]+\/(?:input|output)delta)$/iu
const MAX_PROJECTED_TEXT_BYTES = 64 * 1024

export const isNativeSessionEvent = method =>
  typeof method === 'string' && (SESSION_EVENTS.has(method) || DYNAMIC_SESSION_DELTA_RE.test(method))

function truncateUtf8(value, maxBytes = MAX_PROJECTED_TEXT_BYTES) {
  if (typeof value !== 'string') return undefined
  if (Buffer.byteLength(value) <= maxBytes) return value
  let end = Math.min(value.length, maxBytes)
  while (end > 0 && Buffer.byteLength(value.slice(0, end)) > maxBytes) {
    end = Math.floor(end * 0.85)
  }
  while (end < value.length && Buffer.byteLength(value.slice(0, end + 1)) <= maxBytes) {
    end += 1
  }
  if (end > 0) {
    const code = value.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end -= 1
  }
  return value.slice(0, end)
}

function isUserMessageItem(item) {
  const normalizedType = typeof item.type === 'string'
    ? item.type.trim().toLowerCase().replace(/[-_]/gu, '')
    : ''
  if (normalizedType === 'usermessage') return true
  return normalizedType === 'message'
    && typeof item.role === 'string'
    && item.role.trim().toLowerCase() === 'user'
}

function projectItem(rawItem) {
  const item = object(rawItem)
  const projected = pick(item, ['id', 'type', 'role', 'status', 'toolName', 'tool', 'name'])
  for (const field of ['text', 'summary', 'output']) {
    if (typeof item[field] === 'string') {
      projected[field] = truncateUtf8(item[field], MAX_PROJECTED_TEXT_BYTES)
    }
  }
  if (projected.text === undefined && Array.isArray(item.content)) {
    const sep = isUserMessageItem(item) ? '\n' : ''
    const sepBytes = sep.length
    const parts = []
    let remaining = MAX_PROJECTED_TEXT_BYTES
    for (const part of item.content) {
      const text = object(part).text
      if (typeof text !== 'string' || text.length === 0) continue
      const neededSep = parts.length > 0 ? sepBytes : 0
      if (remaining <= neededSep) break
      const bounded = truncateUtf8(text, remaining - neededSep)
      if (bounded && bounded.length > 0) {
        parts.push(bounded)
        remaining -= neededSep + Buffer.byteLength(bounded)
      }
      if (remaining <= 0) break
    }
    if (parts.length > 0) projected.text = parts.join(sep)
  }
  return projected
}
const pick = (value, fields) =>
  Object.fromEntries(fields.flatMap(field => {
    const found = object(value)[field]
    return found === null || ['string', 'number', 'boolean'].includes(typeof found) ? [[field, found]] : []
  }))
const status = value => {
  if (typeof value === 'string') return value
  const flags = object(value).activeFlags
  return {
    ...pick(value, ['type']),
    ...(Array.isArray(flags) ? { activeFlags: flags.filter(flag => typeof flag === 'string') } : {}),
  }
}
const usageFields = [
  'inputTokens',
  'cachedInputTokens',
  'cacheWriteInputTokens',
  'outputTokens',
  'reasoningOutputTokens',
  'totalTokens',
]

/** Project documented event fields rather than forwarding arbitrary native extension data. */
export function projectNativeSessionEvent(method, value, threadId) {
  const params = object(value)
  const result = {
    threadId,
    ...pick(params, [
      'providerId',
      'modelProvider',
      'turnId',
      'itemId',
      'reviewId',
      'targetItemId',
      'startedAtMs',
      'completedAtMs',
      'contentTokenCount',
      'diff',
      'message',
      'explanation',
      'summaryIndex',
      'threadName',
      'sectionId',
      'projectId',
      'environmentId',
    ]),
  }
  if (typeof params.delta === 'string') {
    result.delta = truncateUtf8(params.delta, MAX_PROJECTED_TEXT_BYTES)
  } else if (typeof object(params.delta).text === 'string') {
    result.delta = { text: truncateUtf8(object(params.delta).text, MAX_PROJECTED_TEXT_BYTES) }
  }
  if (typeof params.text === 'string') result.text = truncateUtf8(params.text, MAX_PROJECTED_TEXT_BYTES)
  if (typeof params.chunk === 'string') result.chunk = truncateUtf8(params.chunk, MAX_PROJECTED_TEXT_BYTES)
  if (params.status !== undefined) result.status = status(params.status)
  if (params.turn !== undefined) {
    const turn = object(params.turn)
    result.turn = pick(turn, ['id', 'status', 'itemsView', 'startedAt', 'completedAt', 'durationMs', 'rootTurnId'])
    if (turn.error !== undefined && turn.error !== null) result.turn.error = pick(turn.error, ['message'])
  }
  if (params.thread !== undefined) {
    const thread = object(params.thread)
    result.thread = pick(thread, [
      'id',
      'name',
      'preview',
      'cwd',
      'model',
      'modelProvider',
      'createdAt',
      'updatedAt',
      'ephemeral',
    ])
    if (thread.status !== undefined) result.thread.status = status(thread.status)
  }
  if (params.item !== undefined) result.item = projectItem(params.item)
  if (params.plan !== undefined && Array.isArray(params.plan)) {
    result.plan = params.plan.map(step => pick(step, ['step', 'status']))
  }
  if (params.goal !== undefined) {
    result.goal = pick(params.goal, [
      'threadId',
      'objective',
      'status',
      'tokenBudget',
      'tokensUsed',
      'timeUsedSeconds',
      'createdAt',
      'updatedAt',
    ])
  }
  if (params.threadSettings !== undefined) {
    result.threadSettings = pick(params.threadSettings, [
      'model',
      'modelProvider',
      'cwd',
      'effort',
      'serviceTier',
      'summary',
      'personality',
    ])
  }
  if (params.tokenUsage !== undefined) {
    const usage = object(params.tokenUsage)
    result.tokenUsage = {
      ...pick(usage, ['modelContextWindow']),
      ...(usage.last === undefined ? {} : { last: pick(usage.last, usageFields) }),
      ...(usage.total === undefined ? {} : { total: pick(usage.total, usageFields) }),
    }
  }
  if (params.readState !== undefined) result.readState = pick(params.readState, ['revision'])
  return { type: 'native-session-event', method, params: result }
}

/** Preserve the documented request fields needed to display and answer the pending request. */
export function projectNativeSessionRequest(method, value) {
  const params = object(value)
  const common = ['threadId', 'turnId', 'itemId', 'reason', 'startedAtMs', 'environmentId']
  const byMethod = {
    'item/commandExecution/requestApproval': [
      'approvalId',
      'kind',
      'command',
      'cwd',
      'commandActions',
      'additionalPermissions',
      'availableDecisions',
      'networkApprovalContext',
      'proposedExecpolicyAmendment',
      'proposedNetworkPolicyAmendments',
    ],
    'item/fileChange/requestApproval': ['grantRoot'],
    'item/permissions/requestApproval': ['cwd', 'permissions'],
    'item/tool/requestUserInput': ['questions', 'isBlocking', 'autoResolutionMs'],
    'mcpServer/elicitation/request': [
      'serverName',
      'mode',
      'message',
      'requestedSchema',
      'url',
      'elicitationId',
      'title',
      'description',
      'challenge',
    ],
  }
  const result = Object.fromEntries(
    [...common, ...(byMethod[method] ?? [])].flatMap(key => params[key] === undefined ? [] : [[key, params[key]]]),
  )
  if (method === 'item/tool/requestUserInput' && Array.isArray(params.questions)) {
    result.questions = params.questions.map(value => {
      const question = object(value)
      return {
        ...pick(question, ['id', 'header', 'question', 'isOther', 'isSecret']),
        ...(question.options === null ? { options: null } : Array.isArray(question.options)
          ? { options: question.options.map(option => pick(option, ['label', 'description'])) }
          : {}),
      }
    })
  }
  return result
}
