export const CORDISX_TOOL_PRESENTATION_CONTRACT = 'cordisx.tool-presentation/v1' as const

export type ToolPresentationPlacement = 'promoted-message' | 'inline-card' | 'step-summary'

export type ToolPresentationStatus =
  | 'sending'
  | 'running'
  | 'pending'
  | 'queued'
  | 'sent'
  | 'delivered'
  | 'completed'
  | 'failed'
  | 'declined'

export type ChannelToolPresentationType =
  | 'channel.send'
  | 'channel.send-many'
  | 'channel.ask'
  | 'channel.reaction'
  | 'channel.memory'

export interface ChannelToolPresentationChannel {
  readonly adapterId: string
  readonly platform: string
}

export interface ChannelToolPresentationTargetItem {
  readonly id?: string
  readonly label?: string
  readonly kind?: 'direct' | 'group'
  readonly replyMode?: 'conversation' | 'reply' | 'thread'
  readonly replyTo?: string
}

export interface ChannelToolPresentationTarget extends ChannelToolPresentationTargetItem {
  readonly count?: number
  readonly targets?: readonly ChannelToolPresentationTargetItem[]
}

export interface ChannelToolPresentationOption {
  readonly label: string
  readonly value?: string
}

export interface ChannelToolPresentationV1 {
  readonly contract: typeof CORDISX_TOOL_PRESENTATION_CONTRACT
  readonly placement: ToolPresentationPlacement
  readonly type: ChannelToolPresentationType
  readonly title?: string
  readonly summary?: string
  readonly channel?: ChannelToolPresentationChannel
  readonly target?: ChannelToolPresentationTarget
  readonly body?: string
  readonly options?: readonly ChannelToolPresentationOption[]
  readonly status?: ToolPresentationStatus
  readonly meta?: Readonly<Record<string, unknown>>
}

const PRESENTED_OPERATIONS = new Set(['send', 'send-many', 'ask', 'reaction', 'memory'])
const MAX_BODY_LENGTH = 8192
const MAX_SUMMARY_LENGTH = 200
const MAX_LABEL_LENGTH = 160
const MAX_TARGETS_LIST = 20
const MAX_OPTIONS_LIST = 10
const MAX_EXTERNAL_IDS = 20

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function nonEmptyString(value: unknown, maxLength = MAX_LABEL_LENGTH): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return trimmed.length > maxLength ? `${trimmed.slice(0, maxLength - 1)}…` : trimmed
}

function boundedBody(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return value.length > MAX_BODY_LENGTH ? `${value.slice(0, MAX_BODY_LENGTH - 1)}…` : value
}

function compactRecord(entries: Record<string, unknown>): Record<string, unknown> | undefined {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(entries)) {
    if (value !== undefined) result[key] = value
  }
  return Object.keys(result).length ? result : undefined
}

function normalizePlatform(adapterId: string): string {
  const lower = adapterId.toLowerCase()
  if (lower === 'feishu' || lower === 'lark') return lower
  return lower
}

function extractChannel(input: Record<string, unknown> | undefined): ChannelToolPresentationChannel | undefined {
  const account = asRecord(input?.account)
  const adapterId = nonEmptyString(account?.adapterId, 64)
  if (!adapterId) return undefined
  return { adapterId, platform: normalizePlatform(adapterId) }
}

function extractTargetItem(value: unknown): ChannelToolPresentationTargetItem | undefined {
  const raw = asRecord(value)
  if (!raw) return undefined
  const id = nonEmptyString(raw.id, 128)
  const explicitLabel = nonEmptyString(raw.label, MAX_LABEL_LENGTH) ?? nonEmptyString(raw.name, MAX_LABEL_LENGTH)
  const label = explicitLabel ?? id
  const kind = raw.kind === 'direct' || raw.kind === 'group' ? raw.kind : undefined
  const replyTo = nonEmptyString(raw.replyTo, 128)
  const replyMode = raw.replyMode === 'conversation' || raw.replyMode === 'reply' || raw.replyMode === 'thread'
    ? raw.replyMode
    : replyTo
    ? 'reply'
    : undefined
  return compactRecord({ id, label, kind, replyMode, replyTo }) as ChannelToolPresentationTargetItem | undefined
}

function extractSendManyTarget(input: Record<string, unknown> | undefined): ChannelToolPresentationTarget | undefined {
  if (!Array.isArray(input?.targets) || !input.targets.length) return undefined
  const items = input.targets
    .slice(0, MAX_TARGETS_LIST)
    .map(extractTargetItem)
    .filter((item): item is ChannelToolPresentationTargetItem => item !== undefined)
  const count = input.targets.length
  if (count === 1 && items[0]) {
    return { ...items[0], count: 1, targets: items }
  }
  const firstLabel = items[0]?.label ?? items[0]?.id
  const label = firstLabel ? `${firstLabel} (+${count - 1})` : `${count} targets`
  const modes = new Set(items.map(item => item.replyMode).filter(Boolean))
  const replyMode = modes.size === 1 ? items[0]?.replyMode : undefined
  return compactRecord({
    label,
    replyMode,
    count,
    targets: items.length ? items : undefined,
  }) as ChannelToolPresentationTarget | undefined
}

function flattenRichtextNode(value: unknown): string {
  const node = asRecord(value)
  if (!node) return ''
  if (node.type === 'text' && typeof node.text === 'string') return node.text
  if (node.type === 'link') {
    const label = typeof node.text === 'string' && node.text.trim() ? node.text : undefined
    const url = typeof node.url === 'string' && node.url.trim() ? node.url : undefined
    return label ?? url ?? ''
  }
  if (node.type === 'mention') {
    const label = nonEmptyString(node.name, 64) ?? nonEmptyString(node.userId, 64)
    return label ? `@${label}` : '@mention'
  }
  if (node.type === 'image') return '[image]'
  return typeof node.text === 'string' ? node.text : ''
}

function flattenRichtextBlocks(blocks: readonly unknown[]): string | undefined {
  const lines: string[] = []
  for (const raw of blocks) {
    const block = asRecord(raw)
    if (!block) continue
    if (block.type === 'paragraph' && Array.isArray(block.nodes)) {
      const line = block.nodes.map(flattenRichtextNode).join('')
      if (line) lines.push(line)
      continue
    }
    if (block.type === 'inline-code' && typeof block.text === 'string') {
      lines.push(`\`${block.text}\``)
      continue
    }
    if (block.type === 'code' && typeof block.text === 'string') {
      const language = nonEmptyString(block.language, 32) ?? ''
      lines.push(`\`\`\`${language}\n${block.text}\n\`\`\``)
      continue
    }
    if (typeof block.text === 'string' && block.text) lines.push(block.text)
  }
  return boundedBody(lines.join('\n'))
}

function extractOutboundContent(
  input: Record<string, unknown> | undefined,
): {
  readonly body?: string | undefined
  readonly title?: string | undefined
  readonly contentType?: string | undefined
} {
  if (!input) return {}
  if (typeof input.text === 'string' && input.text.trim()) {
    return { body: boundedBody(input.text), contentType: 'text' }
  }
  const content = asRecord(input.content) ?? asRecord(input.payload)
  if (!content) return {}
  const type = nonEmptyString(content.type, 32)
  if (type === 'text') {
    return { body: boundedBody(content.text), contentType: 'text' }
  }
  if (type === 'richtext') {
    const body = Array.isArray(content.blocks) ? flattenRichtextBlocks(content.blocks) : undefined
    return { body, contentType: 'richtext' }
  }
  if (type === 'card') {
    const title = nonEmptyString(content.title, 256)
    const body = boundedBody(content.body) ?? title
    return { title, body, contentType: 'card' }
  }
  if (type === 'image' || type === 'audio' || type === 'video' || type === 'file') {
    return { body: `[${type}]`, contentType: type }
  }
  return type ? { contentType: type } : {}
}

function mapDeliveryStateToStatus(state: string | undefined): ToolPresentationStatus | undefined {
  if (!state) return undefined
  if (state === 'sent' || state === 'delivered') return 'sent'
  if (state === 'queued') return 'queued'
  if (state === 'pending' || state === 'sending' || state === 'retrying') return 'pending'
  if (state === 'failed' || state === 'dead-letter' || state === 'cancelled') return 'failed'
  return undefined
}

function extractDeliveryStatus(result: Record<string, unknown>): ToolPresentationStatus {
  const resultStatus = nonEmptyString(result.status, 32)
  if (resultStatus === 'rejected' || resultStatus === 'unavailable') return 'failed'

  if (Array.isArray(result.receipts) && result.receipts.length) {
    const slotStates = result.receipts.map(entry => nonEmptyString(asRecord(entry)?.state, 32))
    if (slotStates.some(state => state === 'failed' || state === 'dead-letter' || state === 'cancelled')) {
      return 'failed'
    }
    if (slotStates.every(state => state === 'sent' || state === 'delivered')) return 'sent'
    if (slotStates.every(state => state === 'queued')) return 'queued'
    if (
      slotStates.some(state => state === 'queued' || state === 'sending' || state === 'retrying' || state === 'pending')
    ) {
      return 'pending'
    }
  } else {
    const singleStatus = mapDeliveryStateToStatus(nonEmptyString(asRecord(result.receipt)?.state, 32))
    if (singleStatus) return singleStatus
  }

  const fromDeliveryState = mapDeliveryStateToStatus(nonEmptyString(result.deliveryState, 32))
  if (fromDeliveryState) return fromDeliveryState

  if (resultStatus === 'partial') {
    return result.attempted === 0 ? 'failed' : 'pending'
  }
  return 'pending'
}

function collectReceipts(result: Record<string, unknown>): Record<string, unknown>[] {
  if (Array.isArray(result.receipts)) {
    return result.receipts.map(asRecord).filter((item): item is Record<string, unknown> => item !== undefined)
  }
  const single = asRecord(result.receipt)
  return single ? [single] : []
}

function buildSendPresentation(
  operation: 'send' | 'send-many',
  input: Record<string, unknown> | undefined,
  result: Record<string, unknown>,
): ChannelToolPresentationV1 {
  const channel = extractChannel(input)
  const target = operation === 'send-many' ? extractSendManyTarget(input) : extractTargetItem(input?.target)
  const { title, body, contentType } = extractOutboundContent(input)
  const receipts = collectReceipts(result)
  const status = extractDeliveryStatus(result)
  const externalIds = receipts
    .map(receipt => nonEmptyString(receipt.externalMessageId, 128))
    .filter((id): id is string => id !== undefined)
    .slice(0, MAX_EXTERNAL_IDS)
  const operationId = nonEmptyString(result.operationId, 128) ?? nonEmptyString(input?.operationId, 128)
  const deliveryState = nonEmptyString(result.deliveryState, 32) ?? nonEmptyString(receipts[0]?.state, 32)
  const code = nonEmptyString(result.code, 80)
  const sentCount = Array.isArray(result.receipts)
    ? receipts.filter(receipt => receipt.state === 'sent' || receipt.state === 'delivered').length
    : undefined
  const targetCount = operation === 'send-many' && Array.isArray(input?.targets) ? input.targets.length : undefined
  const attempted = typeof result.attempted === 'number' ? result.attempted : undefined
  const meta = compactRecord({
    operationId,
    externalMessageId: externalIds[0],
    externalMessageIds: operation === 'send-many' && externalIds.length ? externalIds : undefined,
    deliveryState,
    contentType,
    targetCount,
    sentCount,
    attempted,
    code,
  })
  return compactRecord({
    contract: CORDISX_TOOL_PRESENTATION_CONTRACT,
    placement: 'promoted-message',
    type: operation === 'send-many' ? 'channel.send-many' : 'channel.send',
    title,
    channel,
    target,
    body,
    status,
    meta,
  }) as unknown as ChannelToolPresentationV1
}

function buildAskPresentation(
  input: Record<string, unknown> | undefined,
  result: Record<string, unknown>,
): ChannelToolPresentationV1 {
  const channel = extractChannel(input)
  const target = extractTargetItem(input?.target)
  const body = boundedBody(input?.question)
  const options = Array.isArray(input?.options)
    ? input.options
      .slice(0, MAX_OPTIONS_LIST)
      .map(entry => {
        const option = asRecord(entry)
        const label = nonEmptyString(option?.label, 120)
        if (!label) return undefined
        const value = nonEmptyString(option?.value, 256)
        return value && value !== label ? { label, value } : { label }
      })
      .filter((option): option is ChannelToolPresentationOption => option !== undefined)
    : undefined
  const receipts = collectReceipts(result)
  const status = extractDeliveryStatus(result)
  const operationId = nonEmptyString(result.operationId, 128) ?? nonEmptyString(input?.operationId, 128)
  const externalMessageId = nonEmptyString(receipts[0]?.externalMessageId, 128)
  const deliveryState = nonEmptyString(result.deliveryState, 32) ?? nonEmptyString(receipts[0]?.state, 32)
  const presentation = nonEmptyString(result.presentation, 32)
  const code = nonEmptyString(result.code, 80)
  const meta = compactRecord({
    operationId,
    externalMessageId,
    deliveryState,
    presentation,
    optionsCount: options?.length,
    code,
  })
  return compactRecord({
    contract: CORDISX_TOOL_PRESENTATION_CONTRACT,
    placement: 'promoted-message',
    type: 'channel.ask',
    channel,
    target,
    body,
    options: options?.length ? options : undefined,
    status,
    meta,
  }) as unknown as ChannelToolPresentationV1
}

function buildReactionPresentation(
  input: Record<string, unknown> | undefined,
  result: Record<string, unknown>,
): ChannelToolPresentationV1 {
  const ok = result.status === 'ok'
  const receipt = asRecord(result.receipt)
  const action = input?.action === 'add' || input?.action === 'remove' ? input.action : undefined
  const emojiType = nonEmptyString(receipt?.emojiType, 64) ?? nonEmptyString(input?.emojiType, 64)
  const reactionId = nonEmptyString(receipt?.reactionId, 128) ?? nonEmptyString(input?.reactionId, 128)
  const removed = typeof receipt?.removed === 'boolean' ? receipt.removed : undefined
  const code = nonEmptyString(result.code, 80)
  let summary: string
  if (ok) {
    if (action === 'remove' || removed) {
      summary = emojiType ? `Removed reaction ${emojiType}` : 'Removed reaction'
    } else {
      summary = emojiType ? `Added reaction ${emojiType}` : 'Added reaction'
    }
  } else {
    const verb = action === 'remove' ? 'remove' : 'add'
    summary = code ? `Failed to ${verb} reaction (${code})` : `Failed to ${verb} reaction`
  }
  const meta = compactRecord({ action, emojiType, reactionId, removed, code })
  return compactRecord({
    contract: CORDISX_TOOL_PRESENTATION_CONTRACT,
    placement: 'step-summary',
    type: 'channel.reaction',
    summary: nonEmptyString(summary, MAX_SUMMARY_LENGTH),
    status: ok ? 'completed' : 'failed',
    meta,
  }) as unknown as ChannelToolPresentationV1
}

function countMemoryItems(value: unknown): number | undefined {
  if (Array.isArray(value)) return value.length
  const record = asRecord(value)
  if (!record) return undefined
  if (Array.isArray(record.cards)) return record.cards.length
  if (Array.isArray(record.items)) return record.items.length
  if (Array.isArray(record.records)) return record.records.length
  if (Array.isArray(record.entries)) return record.entries.length
  if (Array.isArray(record.grants)) return record.grants.length
  if (typeof record.id === 'string') return 1
  return undefined
}

function memoryOperationKind(action: string | undefined): 'write' | 'update' | 'recall' | 'delete' | 'manage' {
  if (action === 'remember' || action === 'write') return 'write'
  if (action === 'update') return 'update'
  if (action === 'forget') return 'delete'
  if (
    action === 'recall' || action === 'get' || action === 'search' || action === 'search-page'
    || action === 'navigate' || action === 'batch' || action === 'index'
  ) return 'recall'
  return 'manage'
}

function buildMemoryPresentation(
  input: Record<string, unknown> | undefined,
  result: Record<string, unknown>,
): ChannelToolPresentationV1 {
  const ok = result.status === 'ok'
  const action = nonEmptyString(input?.action, 32)
  const operation = memoryOperationKind(action)
  const payload = asRecord(result.result)
  const inputRecord = asRecord(input?.record)
  const recordId = nonEmptyString(payload?.id, 128) ?? nonEmptyString(input?.id, 128)
  const revision = typeof payload?.revision === 'number'
    ? payload.revision
    : typeof input?.revision === 'number'
    ? input.revision
    : undefined
  const kind = nonEmptyString(payload?.kind, 32) ?? nonEmptyString(inputRecord?.kind, 32)
  const title = nonEmptyString(payload?.title, 120) ?? nonEmptyString(inputRecord?.title, 120)
  const query = nonEmptyString(input?.query, 80)
  const entity = nonEmptyString(input?.entity, 80)
  const code = nonEmptyString(result.code, 80)
  const count = operation === 'recall' || action === 'grant-list' ? countMemoryItems(result.result) : undefined

  let summary: string
  if (!ok) {
    const label = operation === 'write'
      ? 'save memory'
      : operation === 'update'
      ? 'update memory'
      : operation === 'delete'
      ? 'forget memory'
      : operation === 'recall'
      ? 'recall memory'
      : 'run memory action'
    summary = code ? `Failed to ${label} (${code})` : `Failed to ${label}`
  } else if (operation === 'write') {
    summary = title ? `Saved memory: ${title}` : kind ? `Saved ${kind} memory` : 'Saved memory'
  } else if (operation === 'update') {
    summary = title
      ? `Updated memory: ${title}`
      : recordId
      ? `Updated memory ${recordId}`
      : 'Updated memory'
  } else if (operation === 'delete') {
    summary = recordId ? `Forgot memory ${recordId}` : 'Forgot memory'
  } else if (operation === 'recall') {
    if (action === 'get') {
      summary = title
        ? `Recalled memory: ${title}`
        : recordId
        ? `Recalled memory ${recordId}`
        : 'Recalled memory'
    } else if (action === 'index' || action === 'navigate') {
      summary = count !== undefined
        ? `Listed ${count} ${count === 1 ? 'memory' : 'memories'}`
        : 'Loaded memory index'
    } else {
      const base = count !== undefined
        ? `Recalled ${count} ${count === 1 ? 'memory' : 'memories'}`
        : 'Recalled memories'
      summary = query ? `${base} for "${query}"` : base
    }
  } else if (action === 'guide') {
    summary = 'Loaded memory guide'
  } else if (action === 'grant') {
    summary = 'Granted memory access'
  } else if (action === 'revoke') {
    summary = 'Revoked memory grant'
  } else if (action === 'grant-list') {
    summary = count !== undefined
      ? `Listed ${count} memory ${count === 1 ? 'grant' : 'grants'}`
      : 'Listed memory grants'
  } else {
    summary = 'Updated memory identity'
  }

  const meta = compactRecord({
    action,
    operation,
    recordId: operation === 'manage' ? undefined : recordId,
    revision,
    kind,
    title,
    count,
    query,
    entity,
    code,
  })
  return compactRecord({
    contract: CORDISX_TOOL_PRESENTATION_CONTRACT,
    placement: 'step-summary',
    type: 'channel.memory',
    summary: nonEmptyString(summary, MAX_SUMMARY_LENGTH),
    status: ok ? 'completed' : 'failed',
    meta,
  }) as unknown as ChannelToolPresentationV1
}

export function buildChannelToolPresentation(
  operation: string,
  input: unknown,
  result: unknown,
): ChannelToolPresentationV1 | undefined {
  if (!PRESENTED_OPERATIONS.has(operation)) return undefined
  const resultRecord = asRecord(result)
  if (!resultRecord) return undefined
  const inputRecord = asRecord(input)
  if (operation === 'send' || operation === 'send-many') {
    return buildSendPresentation(operation, inputRecord, resultRecord)
  }
  if (operation === 'ask') {
    return buildAskPresentation(inputRecord, resultRecord)
  }
  if (operation === 'reaction') {
    return buildReactionPresentation(inputRecord, resultRecord)
  }
  if (operation === 'memory') {
    return buildMemoryPresentation(inputRecord, resultRecord)
  }
  return undefined
}

/**
 * Attaches an additive `$cordisx` (`cordisx.tool-presentation/v1`) display hint to
 * supported Channel CLI stdout JSON results without modifying any existing fields
 * or exposing private transport tokens, environment paths, or credentials.
 */
export function attachChannelToolPresentation(operation: string, input: unknown, result: unknown): unknown {
  const resultRecord = asRecord(result)
  if (!resultRecord || Object.hasOwn(resultRecord, '$cordisx')) return result
  try {
    const presentation = buildChannelToolPresentation(operation, input, resultRecord)
    if (!presentation) return result
    return { ...resultRecord, $cordisx: presentation }
  } catch {
    return result
  }
}
