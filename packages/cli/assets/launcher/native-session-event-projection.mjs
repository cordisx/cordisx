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
  'turn/diff/updated',
  'turn/plan/updated',
  'item/started',
  'item/completed',
  'item/agentMessage/delta',
  'item/commandExecution/outputDelta',
  'item/fileChange/outputDelta',
  'item/plan/delta',
  'item/mcpToolCall/progress',
  'item/fileChange/patchUpdated',
  'item/reasoning/summaryTextDelta',
  'item/reasoning/summaryPartAdded',
  'item/autoApprovalReview/started',
  'item/autoApprovalReview/completed',
  'error',
])
export const isNativeSessionEvent = method => SESSION_EVENTS.has(method)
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
      'turnId',
      'itemId',
      'reviewId',
      'targetItemId',
      'startedAtMs',
      'completedAtMs',
      'contentTokenCount',
      'delta',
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
  if (params.item !== undefined) result.item = pick(params.item, ['id', 'type', 'status'])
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
