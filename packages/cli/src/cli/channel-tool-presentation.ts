import type { ChannelToolPresentationLabelResolver } from './channel-tool-presentation-labels.js'

export type {
  ChannelToolPresentationLabelAccountQuery,
  ChannelToolPresentationLabelResolver,
  ChannelToolPresentationLabelTargetQuery,
} from './channel-tool-presentation-labels.js'

export const CORDISX_TOOL_PRESENTATION_CONTRACT = 'cordisx.tool-presentation/v1' as const

export type ToolPresentationPlacement = 'promoted-message' | 'inline-card' | 'step-summary'

export type ToolPresentationStatus =
  | 'sending'
  | 'running'
  | 'pending'
  | 'queued'
  | 'sent'
  | 'delivered'
  | 'partial'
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
  readonly accountId?: string
  readonly accountLabel?: string
}

export interface ChannelToolPresentationTargetItem {
  readonly id?: string
  readonly label?: string
  readonly kind?: 'direct' | 'group' | 'thread'
  readonly replyMode?: 'conversation' | 'reply' | 'thread'
  readonly replyTo?: string
  readonly threadId?: string
}

export interface ChannelToolPresentationTarget extends ChannelToolPresentationTargetItem {
  readonly count?: number
  readonly targets?: readonly ChannelToolPresentationTargetItem[]
}

export type ChannelToolPresentationBatchItemStatus =
  | 'sent'
  | 'delivered'
  | 'queued'
  | 'pending'
  | 'failed'

export interface ChannelToolPresentationBatch {
  readonly totalCount: number
  readonly sentCount: number
  readonly queuedCount: number
  readonly pendingCount: number
  readonly failedCount: number
}

export interface ChannelToolPresentationBatchItem {
  readonly target?: ChannelToolPresentationTargetItem
  readonly channel?: ChannelToolPresentationChannel
  readonly body?: string
  readonly title?: string
  readonly status: ChannelToolPresentationBatchItemStatus
  readonly externalMessageId?: string
  readonly code?: string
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
  readonly sentAt?: string
  readonly status?: ToolPresentationStatus
  readonly batch?: ChannelToolPresentationBatch
  readonly items?: readonly ChannelToolPresentationBatchItem[]
  readonly meta?: Readonly<Record<string, unknown>>
}

export interface ChannelToolPresentationOptions {
  readonly labels?: ChannelToolPresentationLabelResolver | undefined
  readonly now?: Date | undefined
}

interface AccountContext {
  readonly adapterId: string
  readonly accountId?: string
  readonly tenantId?: string
}

const PRESENTED_OPERATIONS = new Set(['send', 'send-many', 'ask', 'reaction', 'memory'])
const MAX_BODY_LENGTH = 8192
const MAX_SUMMARY_LENGTH = 200
const MAX_LABEL_LENGTH = 160
const MAX_TARGETS_LIST = 20
const MAX_BATCH_ITEMS = 50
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

function validIsoTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 64) return undefined
  const parsed = Date.parse(trimmed)
  if (!Number.isFinite(parsed)) return undefined
  return new Date(parsed).toISOString()
}

function extractSentAt(
  receipts: readonly Record<string, unknown>[],
  result: Record<string, unknown>,
  now?: Date,
): string {
  let latestMs: number | undefined
  let latestIso: string | undefined
  for (const receipt of receipts) {
    const candidate = validIsoTimestamp(receipt.sentAt)
      ?? validIsoTimestamp(receipt.updatedAt)
      ?? validIsoTimestamp(receipt.createdAt)
    if (!candidate) continue
    const ms = Date.parse(candidate)
    if (latestMs === undefined || ms >= latestMs) {
      latestMs = ms
      latestIso = candidate
    }
  }
  if (latestIso) return latestIso
  const fromResult = validIsoTimestamp(result.sentAt)
    ?? validIsoTimestamp(result.updatedAt)
    ?? validIsoTimestamp(result.createdAt)
  if (fromResult) return fromResult
  return (now ?? new Date()).toISOString()
}

function extractAccountContext(
  accountRaw: Record<string, unknown> | undefined,
  receiptTarget: Record<string, unknown> | undefined,
): AccountContext | undefined {
  const adapterId = nonEmptyString(accountRaw?.adapterId, 64) ?? nonEmptyString(receiptTarget?.adapterId, 64)
  if (!adapterId) return undefined
  const accountId = nonEmptyString(accountRaw?.accountId, 128) ?? nonEmptyString(receiptTarget?.accountId, 128)
  const tenantId = nonEmptyString(accountRaw?.tenantId, 128) ?? nonEmptyString(receiptTarget?.tenantId, 128)
  return compactRecord({ adapterId, accountId, tenantId }) as AccountContext | undefined
}

function extractChannel(
  accountRaw: Record<string, unknown> | undefined,
  receiptTarget: Record<string, unknown> | undefined,
  labels?: ChannelToolPresentationLabelResolver,
): { readonly channel?: ChannelToolPresentationChannel | undefined; readonly context?: AccountContext | undefined } {
  const context = extractAccountContext(accountRaw, receiptTarget)
  if (!context) return {}
  const explicitLabel = nonEmptyString(accountRaw?.accountLabel, MAX_LABEL_LENGTH)
    ?? nonEmptyString(accountRaw?.displayName, MAX_LABEL_LENGTH)
    ?? nonEmptyString(accountRaw?.label, MAX_LABEL_LENGTH)
    ?? nonEmptyString(accountRaw?.name, MAX_LABEL_LENGTH)
  const resolvedLabel = explicitLabel ?? labels?.accountLabel?.(context)
  const accountLabel = resolvedLabel && resolvedLabel !== context.accountId ? resolvedLabel : undefined
  const platform = normalizePlatform(nonEmptyString(accountRaw?.platform, 64) ?? context.adapterId)
  const channel = compactRecord({
    adapterId: context.adapterId,
    platform,
    accountId: context.accountId,
    accountLabel,
  }) as ChannelToolPresentationChannel | undefined
  return { channel, context }
}

function semanticsToReplyMode(semantics: unknown): 'conversation' | 'reply' | 'thread' | undefined {
  if (semantics === 'conversation') return 'conversation'
  if (semantics === 'topic') return 'thread'
  if (semantics === 'reply-chain') return 'reply'
  return undefined
}

function extractTargetItem(
  value: unknown,
  receiptTarget?: Record<string, unknown>,
  accountContext?: AccountContext,
  labels?: ChannelToolPresentationLabelResolver,
): ChannelToolPresentationTargetItem | undefined {
  const raw = asRecord(value)
  if (!raw && !receiptTarget) return undefined
  const id = nonEmptyString(raw?.id, 128)
    ?? nonEmptyString(raw?.conversationId, 128)
    ?? nonEmptyString(receiptTarget?.conversationId, 128)
  const kind: 'direct' | 'group' | 'thread' | undefined = raw?.kind === 'direct' || raw?.kind === 'group'
      || raw?.kind === 'thread'
    ? raw.kind
    : receiptTarget?.kind === 'direct' || receiptTarget?.kind === 'group'
    ? receiptTarget.kind
    : undefined
  const replyTo = nonEmptyString(raw?.replyTo, 128)
  const replyMode = raw?.replyMode === 'conversation' || raw?.replyMode === 'reply' || raw?.replyMode === 'thread'
    ? raw.replyMode
    : semanticsToReplyMode(receiptTarget?.semantics)
      ?? (replyTo ? 'reply' : undefined)
  const explicitThreadId = nonEmptyString(raw?.threadId, 128)
  const receiptThreadId = nonEmptyString(receiptTarget?.threadId, 128)
  const threadId = explicitThreadId
    ?? (receiptThreadId && (receiptThreadId !== id || replyMode === 'thread' || kind === 'thread')
      ? receiptThreadId
      : undefined)
  const explicitLabel = nonEmptyString(raw?.label, MAX_LABEL_LENGTH)
    ?? nonEmptyString(raw?.name, MAX_LABEL_LENGTH)
    ?? nonEmptyString(raw?.conversationName, MAX_LABEL_LENGTH)
  const cachedLabel = (!explicitLabel || explicitLabel === id) && id && accountContext
    ? labels?.targetLabel?.({
      adapterId: accountContext.adapterId,
      ...(accountContext.accountId ? { accountId: accountContext.accountId } : {}),
      ...(accountContext.tenantId ? { tenantId: accountContext.tenantId } : {}),
      conversationId: id,
      ...(kind ? { kind } : {}),
    })
    : undefined
  const label = (explicitLabel && explicitLabel !== id ? explicitLabel : undefined) ?? cachedLabel ?? explicitLabel
    ?? id
  return compactRecord({ id, label, kind, replyMode, replyTo, threadId }) as
    | ChannelToolPresentationTargetItem
    | undefined
}

function buildSendManyTargetSummary(
  targets: readonly (ChannelToolPresentationTargetItem | undefined)[],
  totalCount: number,
): ChannelToolPresentationTarget | undefined {
  if (totalCount <= 0) return undefined
  const items = targets
    .slice(0, MAX_TARGETS_LIST)
    .filter((item): item is ChannelToolPresentationTargetItem => item !== undefined)
  if (totalCount === 1 && items[0]) {
    return { ...items[0], count: 1, targets: items }
  }
  const firstLabel = items[0]?.label ?? items[0]?.id
  const label = firstLabel ? `${firstLabel} (+${totalCount - 1})` : `${totalCount} targets`
  const modes = new Set(items.map(item => item.replyMode).filter(Boolean))
  const replyMode = modes.size === 1 ? items[0]?.replyMode : undefined
  return compactRecord({
    label,
    replyMode,
    count: totalCount,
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

function mapDeliveryStateToItemStatus(state: string | undefined): ChannelToolPresentationBatchItemStatus | undefined {
  if (!state) return undefined
  if (state === 'delivered') return 'delivered'
  if (state === 'sent') return 'sent'
  if (state === 'queued') return 'queued'
  if (state === 'pending' || state === 'sending' || state === 'retrying') return 'pending'
  if (state === 'failed' || state === 'dead-letter' || state === 'cancelled') return 'failed'
  return undefined
}

function extractSingleDeliveryStatus(result: Record<string, unknown>): ToolPresentationStatus {
  const resultStatus = nonEmptyString(result.status, 32)
  if (resultStatus === 'rejected' || resultStatus === 'unavailable') return 'failed'

  const receiptStatus = mapDeliveryStateToItemStatus(nonEmptyString(asRecord(result.receipt)?.state, 32))
  if (receiptStatus) return receiptStatus

  const fromDeliveryState = mapDeliveryStateToItemStatus(nonEmptyString(result.deliveryState, 32))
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

function channelSignature(channel: ChannelToolPresentationChannel | undefined): string {
  if (!channel) return ''
  return JSON.stringify([channel.adapterId, channel.platform, channel.accountId ?? '', channel.accountLabel ?? ''])
}

function buildSingleSendPresentation(
  input: Record<string, unknown> | undefined,
  result: Record<string, unknown>,
  options?: ChannelToolPresentationOptions,
): ChannelToolPresentationV1 {
  const receipt = asRecord(result.receipt)
  const receiptTarget = asRecord(receipt?.target)
  const { channel, context } = extractChannel(asRecord(input?.account), receiptTarget, options?.labels)
  const target = extractTargetItem(input?.target, receiptTarget, context, options?.labels)
  const { title, body, contentType } = extractOutboundContent(input)
  const receipts = collectReceipts(result)
  const status = extractSingleDeliveryStatus(result)
  const sentAt = extractSentAt(receipts, result, options?.now)
  const externalMessageId = nonEmptyString(receipt?.externalMessageId, 128)
  const operationId = nonEmptyString(result.operationId, 128) ?? nonEmptyString(input?.operationId, 128)
  const deliveryState = nonEmptyString(result.deliveryState, 32) ?? nonEmptyString(receipt?.state, 32)
  const code = nonEmptyString(result.code, 80) ?? nonEmptyString(receipt?.code, 80)
  const meta = compactRecord({
    operationId,
    externalMessageId,
    deliveryState,
    contentType,
    code,
  })
  return compactRecord({
    contract: CORDISX_TOOL_PRESENTATION_CONTRACT,
    placement: 'promoted-message',
    type: 'channel.send',
    title,
    channel,
    target,
    body,
    sentAt,
    status,
    meta,
  }) as unknown as ChannelToolPresentationV1
}

function resolveBatchItemStatus(
  receipt: Record<string, unknown> | undefined,
  result: Record<string, unknown>,
  resultStatus: string | undefined,
  topLevelCode: string | undefined,
): { readonly status: ChannelToolPresentationBatchItemStatus; readonly code?: string } {
  const receiptCode = nonEmptyString(receipt?.code, 80)
  const fromReceipt = mapDeliveryStateToItemStatus(nonEmptyString(receipt?.state, 32))
  if (fromReceipt) {
    return receiptCode ? { status: fromReceipt, code: receiptCode } : { status: fromReceipt }
  }
  if (resultStatus === 'rejected' || resultStatus === 'unavailable') {
    const code = receiptCode ?? topLevelCode
    return code ? { status: 'failed', code } : { status: 'failed' }
  }
  if (resultStatus === 'partial') {
    const code = receiptCode ?? topLevelCode
    const status: ChannelToolPresentationBatchItemStatus = result.attempted === 0 ? 'failed' : 'pending'
    return code ? { status, code } : { status }
  }
  const fromDeliveryState = mapDeliveryStateToItemStatus(nonEmptyString(result.deliveryState, 32))
  const status = fromDeliveryState ?? 'pending'
  return receiptCode ? { status, code: receiptCode } : { status }
}

function buildSendManyPresentation(
  input: Record<string, unknown> | undefined,
  result: Record<string, unknown>,
  options?: ChannelToolPresentationOptions,
): ChannelToolPresentationV1 {
  const resultStatus = nonEmptyString(result.status, 32)
  const topLevelCode = nonEmptyString(result.code, 80)
  const sharedAccount = asRecord(input?.account)
  const sharedContent = extractOutboundContent(input)

  const usesItemsInput = Array.isArray(input?.items) && input.items.length > 0
  const rawEntries = usesItemsInput
    ? (input!.items as readonly unknown[])
    : Array.isArray(input?.targets) && input.targets.length > 0
    ? (input!.targets as readonly unknown[])
    : undefined
  const rawReceipts = Array.isArray(result.receipts)
    ? (result.receipts as readonly unknown[])
    : result.receipt !== undefined
    ? [result.receipt]
    : []
  const totalCount = rawEntries ? Math.max(rawEntries.length, rawReceipts.length) : rawReceipts.length

  const resolvedEntries: {
    readonly target?: ChannelToolPresentationTargetItem | undefined
    readonly channel?: ChannelToolPresentationChannel | undefined
    readonly body?: string | undefined
    readonly title?: string | undefined
    readonly contentType?: string | undefined
    readonly status: ChannelToolPresentationBatchItemStatus
    readonly externalMessageId?: string | undefined
    readonly code?: string | undefined
  }[] = []

  let sentCount = 0
  let queuedCount = 0
  let pendingCount = 0
  let failedCount = 0

  for (let i = 0; i < totalCount; i += 1) {
    const entry = asRecord(rawEntries?.[i])
    const receipt = asRecord(rawReceipts[i])
    const receiptTarget = asRecord(receipt?.target)
    const entryAccount = asRecord(entry?.channel) ?? asRecord(entry?.account) ?? sharedAccount
    const { channel: itemChannel, context: itemContext } = extractChannel(entryAccount, receiptTarget, options?.labels)
    const targetRaw = usesItemsInput ? (asRecord(entry?.target) ?? entry) : entry
    const itemTarget = extractTargetItem(targetRaw, receiptTarget, itemContext, options?.labels)
    const ownContent = extractOutboundContent(entry)
    const itemBody = ownContent.body ?? sharedContent.body
    const itemTitle = ownContent.title ?? (ownContent.body === undefined ? sharedContent.title : undefined)
    const itemContentType = ownContent.contentType ?? sharedContent.contentType
    const { status: itemStatus, code: itemCode } = resolveBatchItemStatus(receipt, result, resultStatus, topLevelCode)
    const externalMessageId = nonEmptyString(receipt?.externalMessageId, 128)

    if (itemStatus === 'sent' || itemStatus === 'delivered') sentCount += 1
    else if (itemStatus === 'queued') queuedCount += 1
    else if (itemStatus === 'failed') failedCount += 1
    else pendingCount += 1

    resolvedEntries.push({
      target: itemTarget,
      channel: itemChannel,
      body: itemBody,
      title: itemTitle,
      contentType: itemContentType,
      status: itemStatus,
      externalMessageId,
      code: itemCode,
    })
  }

  const bodyKeys = new Set(resolvedEntries.map(entry => JSON.stringify([entry.title ?? '', entry.body ?? ''])))
  const isHeterogeneousBody = totalCount > 1 && bodyKeys.size > 1

  const nonEmptyChannels = resolvedEntries.map(entry => entry.channel).filter(
    (entry): entry is ChannelToolPresentationChannel => entry !== undefined,
  )
  const channelKeys = new Set(nonEmptyChannels.map(channelSignature))
  const isHeterogeneousChannel = channelKeys.size > 1

  const firstReceiptTarget = asRecord(asRecord(rawReceipts[0])?.target)
  const topChannel = sharedAccount
    ? extractChannel(sharedAccount, firstReceiptTarget, options?.labels).channel
    : !isHeterogeneousChannel
    ? nonEmptyChannels[0]
    : undefined

  const topBody = isHeterogeneousBody ? undefined : (sharedContent.body ?? resolvedEntries[0]?.body)
  const topTitle = isHeterogeneousBody ? undefined : (sharedContent.title ?? resolvedEntries[0]?.title)
  const contentTypes = new Set(resolvedEntries.map(entry => entry.contentType).filter(Boolean))
  const contentType = sharedContent.contentType
    ?? (contentTypes.size === 1 ? resolvedEntries[0]?.contentType : undefined)

  const items: ChannelToolPresentationBatchItem[] = resolvedEntries
    .slice(0, MAX_BATCH_ITEMS)
    .map(entry =>
      compactRecord({
        target: entry.target,
        channel: isHeterogeneousChannel || !topChannel ? entry.channel : undefined,
        body: isHeterogeneousBody || topBody === undefined ? entry.body : undefined,
        title: isHeterogeneousBody ? entry.title : undefined,
        status: entry.status,
        externalMessageId: entry.externalMessageId,
        code: entry.code,
      }) as unknown as ChannelToolPresentationBatchItem
    )

  const batch: ChannelToolPresentationBatch | undefined = totalCount > 0
    ? { totalCount, sentCount, queuedCount, pendingCount, failedCount }
    : undefined

  let status: ToolPresentationStatus
  if (resultStatus === 'rejected' || resultStatus === 'unavailable') {
    status = 'failed'
  } else if (totalCount > 0) {
    if (sentCount === totalCount) {
      status = resolvedEntries.every(entry => entry.status === 'delivered') ? 'delivered' : 'sent'
    } else if (sentCount > 0) {
      status = 'partial'
    } else if (failedCount > 0) {
      status = 'failed'
    } else if (queuedCount === totalCount) {
      status = 'queued'
    } else {
      status = 'pending'
    }
  } else {
    status = extractSingleDeliveryStatus(result)
  }

  const receipts = collectReceipts(result)
  const sentAt = extractSentAt(receipts, result, options?.now)
  const target = buildSendManyTargetSummary(resolvedEntries.map(entry => entry.target), totalCount)
  const externalIds = receipts
    .map(receipt => nonEmptyString(receipt.externalMessageId, 128))
    .filter((id): id is string => id !== undefined)
    .slice(0, MAX_EXTERNAL_IDS)
  const operationId = nonEmptyString(result.operationId, 128) ?? nonEmptyString(input?.operationId, 128)
  const deliveryState = nonEmptyString(result.deliveryState, 32) ?? nonEmptyString(receipts[0]?.state, 32)
  const attempted = typeof result.attempted === 'number' ? result.attempted : undefined
  const meta = compactRecord({
    operationId,
    externalMessageId: externalIds[0],
    externalMessageIds: externalIds.length ? externalIds : undefined,
    deliveryState,
    contentType,
    targetCount: totalCount > 0 ? totalCount : undefined,
    sentCount: Array.isArray(result.receipts) || totalCount > 0 ? sentCount : undefined,
    attempted,
    code: topLevelCode,
  })
  return compactRecord({
    contract: CORDISX_TOOL_PRESENTATION_CONTRACT,
    placement: 'promoted-message',
    type: 'channel.send-many',
    title: topTitle,
    channel: topChannel,
    target,
    body: topBody,
    sentAt,
    status,
    batch,
    items: items.length ? items : undefined,
    meta,
  }) as unknown as ChannelToolPresentationV1
}

function buildAskPresentation(
  input: Record<string, unknown> | undefined,
  result: Record<string, unknown>,
  options?: ChannelToolPresentationOptions,
): ChannelToolPresentationV1 {
  const receipt = asRecord(result.receipt)
  const receiptTarget = asRecord(receipt?.target)
  const { channel, context } = extractChannel(asRecord(input?.account), receiptTarget, options?.labels)
  const target = extractTargetItem(input?.target, receiptTarget, context, options?.labels)
  const body = boundedBody(input?.question)
  const askOptions = Array.isArray(input?.options)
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
  const status = extractSingleDeliveryStatus(result)
  const sentAt = extractSentAt(receipts, result, options?.now)
  const operationId = nonEmptyString(result.operationId, 128) ?? nonEmptyString(input?.operationId, 128)
  const externalMessageId = nonEmptyString(receipts[0]?.externalMessageId, 128)
  const deliveryState = nonEmptyString(result.deliveryState, 32) ?? nonEmptyString(receipts[0]?.state, 32)
  const presentation = nonEmptyString(result.presentation, 32)
  const code = nonEmptyString(result.code, 80) ?? nonEmptyString(receipt?.code, 80)
  const meta = compactRecord({
    operationId,
    externalMessageId,
    deliveryState,
    presentation,
    optionsCount: askOptions?.length,
    code,
  })
  return compactRecord({
    contract: CORDISX_TOOL_PRESENTATION_CONTRACT,
    placement: 'promoted-message',
    type: 'channel.ask',
    channel,
    target,
    body,
    options: askOptions?.length ? askOptions : undefined,
    sentAt,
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
  options?: ChannelToolPresentationOptions,
): ChannelToolPresentationV1 | undefined {
  if (!PRESENTED_OPERATIONS.has(operation)) return undefined
  const resultRecord = asRecord(result)
  if (!resultRecord) return undefined
  const inputRecord = asRecord(input)
  if (operation === 'send') {
    return buildSingleSendPresentation(inputRecord, resultRecord, options)
  }
  if (operation === 'send-many') {
    return buildSendManyPresentation(inputRecord, resultRecord, options)
  }
  if (operation === 'ask') {
    return buildAskPresentation(inputRecord, resultRecord, options)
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
export function attachChannelToolPresentation(
  operation: string,
  input: unknown,
  result: unknown,
  options?: ChannelToolPresentationOptions,
): unknown {
  const resultRecord = asRecord(result)
  if (!resultRecord || Object.hasOwn(resultRecord, '$cordisx')) return result
  try {
    const presentation = buildChannelToolPresentation(operation, input, resultRecord, options)
    if (!presentation) return result
    return { ...resultRecord, $cordisx: presentation }
  } catch {
    return result
  }
}
