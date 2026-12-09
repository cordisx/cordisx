import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import type { CordisXTaskContentItem, CordisXTurnProjection } from '../platform-contracts.js'
import { extractMcpAppToolHint } from '../platform-mcp-apps.js'
import { appendToolCallOutput, formatToolCallText } from '../providers/tool-call-projection.js'
import { type JsonLineWithOffsets, scanJsonLinesBackward } from './jsonl-tail-scanner.js'
import type { LocalTranscriptFormat, TailReadOptions, TailReadResult } from './types.js'

const DEFAULT_TURN_LIMIT = 30
const MAX_TURN_LIMIT = 100
const DEFAULT_MAX_SERIALIZED_BYTES = 340 * 1024
const MAX_SINGLE_ITEM_CHARS = 48 * 1024
const MAX_ITEMS_PER_TURN = 64
const MAX_TRANSCRIPT_TOOL_ARGS_CHARS = 12 * 1024
const MAX_TRANSCRIPT_TOOL_OUTPUT_CHARS = 8 * 1024
const MAX_CODEX_TOOL_OUTPUT_LINE_BYTES = 256 * 1024
const TRUNCATION_NOTICE = '\n\n… [单条消息较长，已截断展示]'

type Activity = NonNullable<CordisXTaskContentItem['activity']>

interface AnchoredTurn {
  readonly turn: CordisXTurnProjection
  readonly startOffset: number
}

function asObj(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

function asStr(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined
}

function clampItemText(text: string, maxChars = MAX_SINGLE_ITEM_CHARS): string {
  if (text.length <= maxChars) return text
  return text.slice(0, maxChars) + TRUNCATION_NOTICE
}

function makeToolActivity(name: string, state: Activity['state'] = 'completed'): Activity {
  const safeName = /^[a-zA-Z0-9_.:-]{1,128}(?: \/ [a-zA-Z0-9_.:-]{1,128})?$/u.test(name)
    ? name
    : name.replace(/[^a-zA-Z0-9_.:-]/gu, '_').slice(0, 128) || 'tool'
  return {
    contract: 'cordisx.platform-history-activity/v1',
    schemaVersion: 1,
    kind: 'tool',
    state,
    name: safeName,
  }
}

function makeCompactionActivity(): Activity {
  return {
    contract: 'cordisx.platform-history-activity/v1',
    schemaVersion: 1,
    kind: 'compaction',
    state: 'completed',
  }
}

export function parseBeforeCursorOffset(cursor: string | undefined): number | undefined {
  if (!cursor) return undefined
  const match = /^v1:(\d+)$/u.exec(cursor.trim())
  if (!match) return undefined
  const value = Number(match[1])
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

export function parseBeforeCursorIndex(cursor: string | undefined): number | undefined {
  if (!cursor) return undefined
  const match = /^v1:turn:(\d+)$/u.exec(cursor.trim())
  if (!match) return undefined
  const value = Number(match[1])
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function sanitizeTurn(turn: CordisXTurnProjection): CordisXTurnProjection {
  const cappedItems = turn.items.slice(0, MAX_ITEMS_PER_TURN).map(item => ({
    ...item,
    ...(item.text !== undefined ? { text: clampItemText(item.text) } : {}),
  }))
  return { ...turn, items: cappedItems }
}

function fitAnchoredTurnsToBudget(
  anchored: readonly AnchoredTurn[],
  limit: number,
  hasOlderBeforeWindow: boolean,
  maxBytes: number,
): {
  readonly turns: readonly CordisXTurnProjection[]
  readonly hasOlderTurns: boolean
  readonly nextBeforeCursor?: string
} {
  if (anchored.length === 0) {
    return { turns: [], hasOlderTurns: false }
  }
  const windowSlice = anchored.length > limit ? anchored.slice(anchored.length - limit) : anchored
  let hasOlder = hasOlderBeforeWindow || anchored.length > limit

  const selected: AnchoredTurn[] = []
  let usedBytes = 2
  for (let i = windowSlice.length - 1; i >= 0; i -= 1) {
    const candidate = windowSlice[i]!
    const sanitized = sanitizeTurn(candidate.turn)
    const entryBytes = Buffer.byteLength(JSON.stringify(sanitized)) + 2
    if (selected.length > 0 && usedBytes + entryBytes > maxBytes) {
      hasOlder = true
      break
    }
    if (selected.length === 0 && entryBytes > maxBytes) {
      // Even a single massive turn must fit inside the Host 512 KB RPC envelope.
      const aggressiveItems = sanitized.items.slice(0, 16).map(item => ({
        ...item,
        ...(item.text !== undefined ? { text: clampItemText(item.text, 12 * 1024) } : {}),
      }))
      selected.push({ startOffset: candidate.startOffset, turn: { ...sanitized, items: aggressiveItems } })
      if (i > 0) hasOlder = true
      break
    }
    selected.push({ startOffset: candidate.startOffset, turn: sanitized })
    usedBytes += entryBytes
  }

  selected.reverse()
  const oldestIncluded = selected[0]
  const nextBeforeCursor = hasOlder && oldestIncluded && oldestIncluded.startOffset > 0
    ? `v1:${oldestIncluded.startOffset}`
    : undefined
  return {
    turns: selected.map(item => item.turn),
    hasOlderTurns: Boolean(nextBeforeCursor),
    ...(nextBeforeCursor ? { nextBeforeCursor } : {}),
  }
}

const CODEX_SKIP_MARKERS = [
  Buffer.from('"world_state"'),
  Buffer.from('"additional_tools"'),
  Buffer.from('"token_count"'),
]

const CODEX_LARGE_OUTPUT_MARKERS = [
  Buffer.from('"custom_tool_call_output"'),
  Buffer.from('"function_call_output"'),
]

function shouldSkipLargeCodexLine(buf: Buffer): boolean {
  if (buf.length < 8192) return false
  if (CODEX_SKIP_MARKERS.some(marker => buf.includes(marker))) return true
  if (buf.length >= MAX_CODEX_TOOL_OUTPUT_LINE_BYTES) {
    return CODEX_LARGE_OUTPUT_MARKERS.some(marker => buf.includes(marker))
  }
  return false
}

const CODEX_INJECTED_USER_PREFIXES = [
  '# AGENTS.md instructions',
  '<INSTRUCTIONS>',
  '<environment_context>',
  '<permissions instructions>',
  '<collaboration_mode>',
  '<skills_instructions>',
  '<subagent_notification>',
]

function isInjectedCodexUserText(text: string): boolean {
  const trimmed = text.trimStart()
  return CODEX_INJECTED_USER_PREFIXES.some(prefix => trimmed.startsWith(prefix))
}

function extractCodexContentText(content: unknown): string | undefined {
  if (typeof content === 'string') return content.trim() ? content : undefined
  if (!Array.isArray(content)) return undefined
  const parts: string[] = []
  for (const raw of content) {
    const item = asObj(raw)
    if (!item) continue
    const t = asStr(item.type)?.toLowerCase()
    if (
      (t === 'text' || t === 'input_text' || t === 'output_text' || t === 'summary_text')
      && typeof item.text === 'string'
    ) {
      parts.push(item.text)
    }
  }
  const joined = parts.join('\n')
  return joined.trim() ? joined : undefined
}

function isCodexRealUserRecord(record: Record<string, unknown>): boolean {
  const type = record.type
  const payload = asObj(record.payload)
  if (!payload) return false
  if (type === 'event_msg') {
    if (payload.type === 'user_message') return true
    if (payload.type === 'item_completed' && asObj(payload.item)?.type === 'UserMessage') return true
    return false
  }
  if (type === 'response_item' && payload.type === 'message' && payload.role === 'user') {
    const meta = asObj(payload.internal_chat_message_metadata_passthrough)
    const kinds = Array.isArray(meta?.content_item_kinds) ? meta.content_item_kinds : undefined
    if (kinds?.includes('user.text')) return true
    const text = extractCodexContentText(payload.content)
    return Boolean(text && !isInjectedCodexUserText(text))
  }
  return false
}

export async function readCodexRolloutTail(filePath: string, options: TailReadOptions = {}): Promise<TailReadResult> {
  const limit = Math.max(1, Math.min(MAX_TURN_LIMIT, options.limit ?? DEFAULT_TURN_LIMIT))
  const beforeOffset = parseBeforeCursorOffset(options.beforeCursor)
  const maxBytes = options.maxSerializedBytes ?? DEFAULT_MAX_SERIALIZED_BYTES

  const collected: JsonLineWithOffsets[] = []
  let taskStartedSeen = 0
  let fallbackUserMessagesSeen = 0
  let detectedModelId: string | undefined
  let detectedCwd: string | undefined

  const scan = await scanJsonLinesBackward(filePath, {
    ...(beforeOffset !== undefined ? { beforeOffset } : {}),
    shouldSkipRawLine: shouldSkipLargeCodexLine,
    onRecord(entry) {
      const { record } = entry
      const type = record.type
      const payload = asObj(record.payload)

      if (!detectedCwd && (type === 'session_meta' || type === 'turn_context') && typeof payload?.cwd === 'string') {
        detectedCwd = payload.cwd
      }
      if (!detectedModelId && payload) {
        if (type === 'token_usage_record' && typeof payload.model === 'string') detectedModelId = payload.model
        else if (type === 'event_msg' && payload.type === 'thread_settings_applied') {
          const model = asStr(asObj(payload.thread_settings)?.model)
          if (model) detectedModelId = model
        }
      }

      collected.push(entry)

      if (type === 'event_msg' && payload?.type === 'task_started') {
        taskStartedSeen += 1
        // Collect `limit + 1` turn starts so we know with certainty whether an older turn exists.
        if (taskStartedSeen >= limit + 1) return 'stop'
      } else if (taskStartedSeen === 0 && isCodexRealUserRecord(record)) {
        fallbackUserMessagesSeen += 1
        if (fallbackUserMessagesSeen >= limit + 1) return 'stop'
      }
      return 'continue'
    },
  })

  collected.reverse()

  interface WorkingCodexTurn {
    id: string
    startOffset: number
    state: CordisXTurnProjection['state']
    items: CordisXTaskContentItem[]
    seenItemIds: Set<string>
    seenUserTexts: Set<string>
    seenAssistantTexts: Set<string>
  }

  const turns: WorkingCodexTurn[] = []
  const turnsById = new Map<string, WorkingCodexTurn>()
  const toolItemsByCallId = new Map<string, { turn: WorkingCodexTurn; itemIndex: number; rawName: string }>()
  let currentTurn: WorkingCodexTurn | undefined

  const ensureTurn = (turnId: string | undefined, offset: number): WorkingCodexTurn => {
    if (turnId && turnsById.has(turnId)) {
      currentTurn = turnsById.get(turnId)!
      return currentTurn
    }
    if (!turnId && currentTurn) return currentTurn
    const id = turnId ?? `turn-${offset}`
    const created: WorkingCodexTurn = {
      id,
      startOffset: offset,
      state: 'completed',
      items: [],
      seenItemIds: new Set(),
      seenUserTexts: new Set(),
      seenAssistantTexts: new Set(),
    }
    turns.push(created)
    turnsById.set(id, created)
    currentTurn = created
    return created
  }

  for (const { record, startOffset } of collected) {
    const type = record.type
    const payload = asObj(record.payload)
    if (!payload) continue

    if (type === 'event_msg') {
      const pt = payload.type
      const turnId = asStr(payload.turn_id) ?? asStr(payload.root_turn_id)
      if (pt === 'task_started') {
        const t = ensureTurn(turnId ?? `turn-${startOffset}`, startOffset)
        t.state = 'in-progress'
      } else if (pt === 'task_complete') {
        const t = ensureTurn(turnId, startOffset)
        t.state = 'completed'
        const lastMsg = asStr(payload.last_agent_message)
        if (lastMsg && !t.items.some(i => i.kind === 'assistant-message')) {
          t.items.push({ id: `${t.id}-final`, kind: 'assistant-message', text: lastMsg })
          t.seenAssistantTexts.add(lastMsg.trim())
        }
      } else if (pt === 'turn_aborted') {
        const t = ensureTurn(turnId, startOffset)
        t.state = 'interrupted'
      } else if (pt === 'context_compacted' || pt === 'compacted') {
        const t = ensureTurn(turnId, startOffset)
        t.items.push({ id: `compact-${startOffset}`, kind: 'unknown', activity: makeCompactionActivity() })
      } else if (pt === 'user_message' && typeof payload.message === 'string' && payload.message.trim()) {
        const t = currentTurn && currentTurn.items.length === 0
          ? currentTurn
          : ensureTurn(turnId ?? `turn-${startOffset}`, startOffset)
        const text = payload.message
        if (!t.seenUserTexts.has(text.trim())) {
          t.seenUserTexts.add(text.trim())
          t.items.push({ id: `user-${startOffset}`, kind: 'user-message', text })
        }
      } else if (pt === 'agent_message' && typeof payload.message === 'string' && payload.message.trim()) {
        const t = ensureTurn(turnId, startOffset)
        const text = payload.message
        if (!t.seenAssistantTexts.has(text.trim())) {
          t.seenAssistantTexts.add(text.trim())
          t.items.push({ id: `agent-${startOffset}`, kind: 'assistant-message', text })
        }
      } else if (pt === 'item_completed') {
        const item = asObj(payload.item)
        if (!item) continue
        const t = ensureTurn(turnId, startOffset)
        const itemId = asStr(item.id) ?? `item-${startOffset}`
        if (item.type === 'UserMessage') {
          const text = extractCodexContentText(item.content)
          if (text && !t.seenUserTexts.has(text.trim())) {
            t.seenUserTexts.add(text.trim())
            t.seenItemIds.add(itemId)
            const clientId = asStr(item.client_id)
            t.items.push({
              id: itemId,
              kind: 'user-message',
              text,
              ...(clientId && /^[A-Za-z0-9._:-]{1,160}$/u.test(clientId)
                ? {
                  inputAssociation: {
                    contract: 'cordisx.platform-history-input-association/v1',
                    schemaVersion: 1,
                    inputId: clientId,
                  },
                }
                : {}),
            })
          }
        } else if (item.type === 'AgentMessage') {
          const text = extractCodexContentText(item.content) ?? asStr(item.text)
          if (text && !t.seenItemIds.has(itemId) && !t.seenAssistantTexts.has(text.trim())) {
            t.seenItemIds.add(itemId)
            t.seenAssistantTexts.add(text.trim())
            t.items.push({ id: itemId, kind: 'assistant-message', text })
          }
        }
      }
      continue
    }

    if (type === 'response_item') {
      const pt = payload.type
      const meta = asObj(payload.internal_chat_message_metadata_passthrough)
      const metaTurnId = asStr(meta?.turn_id)
      if (pt === 'message') {
        const role = payload.role
        const itemId = asStr(payload.id) ?? `msg-${startOffset}`
        if (role === 'user' && isCodexRealUserRecord(record)) {
          const text = extractCodexContentText(payload.content)
          if (!text) continue
          const t = metaTurnId
            ? ensureTurn(metaTurnId, startOffset)
            : currentTurn && !currentTurn.items.some(i => i.kind === 'assistant-message')
            ? currentTurn
            : ensureTurn(`turn-${startOffset}`, startOffset)
          if (!t.seenItemIds.has(itemId) && !t.seenUserTexts.has(text.trim())) {
            t.seenItemIds.add(itemId)
            t.seenUserTexts.add(text.trim())
            t.items.push({ id: itemId, kind: 'user-message', text })
          }
        } else if (role === 'assistant') {
          const text = extractCodexContentText(payload.content)
          if (!text) continue
          const t = ensureTurn(metaTurnId, startOffset)
          if (!t.seenItemIds.has(itemId) && !t.seenAssistantTexts.has(text.trim())) {
            t.seenItemIds.add(itemId)
            t.seenAssistantTexts.add(text.trim())
            t.items.push({ id: itemId, kind: 'assistant-message', text })
          }
        }
      } else if (pt === 'reasoning') {
        const summaryText = extractCodexContentText(payload.summary)
        if (!summaryText) continue
        const t = ensureTurn(metaTurnId, startOffset)
        const itemId = asStr(payload.id) ?? `rs-${startOffset}`
        if (!t.seenItemIds.has(itemId)) {
          t.seenItemIds.add(itemId)
          t.items.push({ id: itemId, kind: 'reasoning', text: summaryText })
        }
      } else if (pt === 'function_call' || pt === 'custom_tool_call') {
        const t = ensureTurn(metaTurnId, startOffset)
        const callId = asStr(payload.call_id)
        const itemId = asStr(payload.id) ?? callId ?? `tool-${startOffset}`
        if (!t.seenItemIds.has(itemId)) {
          t.seenItemIds.add(itemId)
          const rawName = [asStr(payload.namespace), asStr(payload.name)].filter(Boolean).join(' / ') || String(pt)
          const rawStatus = asStr(payload.status)
          const state: Activity['state'] = rawStatus === 'completed'
            ? 'completed'
            : rawStatus === 'in_progress' || rawStatus === 'inProgress'
            ? 'in-progress'
            : rawStatus === 'failed'
            ? 'failed'
            : 'completed'
          const rawArgs = payload.arguments ?? payload.input
          const mcpApp = extractMcpAppToolHint({
            serverName: payload.namespace,
            toolName: payload.name,
            rawName: payload.name,
            arguments: rawArgs,
          })
          const detailText = formatToolCallText({
            arguments: rawArgs,
            maxArgsChars: MAX_TRANSCRIPT_TOOL_ARGS_CHARS,
          })
          const itemIndex = t.items.length
          t.items.push({
            id: itemId,
            kind: 'tool',
            text: detailText ?? rawName,
            activity: makeToolActivity(rawName, state),
            ...(mcpApp ? { mcpApp } : {}),
          })
          if (callId) {
            toolItemsByCallId.set(callId, { turn: t, itemIndex, rawName })
          }
        }
      } else if (pt === 'function_call_output' || pt === 'custom_tool_call_output') {
        const callId = asStr(payload.call_id)
        if (!callId) continue
        const linked = toolItemsByCallId.get(callId)
        if (!linked) continue
        const existing = linked.turn.items[linked.itemIndex]
        if (!existing) continue
        const updatedText = appendToolCallOutput(
          existing.text,
          linked.rawName,
          payload.output,
          MAX_TRANSCRIPT_TOOL_OUTPUT_CHARS,
        )
        if (updatedText !== undefined && updatedText !== existing.text) {
          linked.turn.items[linked.itemIndex] = { ...existing, text: updatedText }
        }
      }
    }
  }

  const nonEmptyAnchored: AnchoredTurn[] = turns
    .filter(t => t.items.length > 0)
    .map(t => ({
      startOffset: t.startOffset,
      turn: { id: t.id, state: t.state, items: t.items },
    }))

  const fitted = fitAnchoredTurnsToBudget(
    nonEmptyAnchored,
    limit,
    !scan.reachedBeginning,
    maxBytes,
  )

  return {
    ...fitted,
    ...(detectedModelId ? { detectedModelId } : {}),
    ...(detectedCwd ? { detectedCwd } : {}),
  }
}

export function cleanAntigravityUserContent(raw: string): string {
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/u.exec(raw)
  if (match && match[1]!.trim()) return match[1]!.trim()
  return raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gu, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gu, '')
    .replace(/<EPHEMERAL_MESSAGE>[\s\S]*?<\/EPHEMERAL_MESSAGE>/gu, '')
    .trim()
}

function cleanAntigravitySystemFallback(raw: string): string {
  const match = /<SYSTEM_MESSAGE>\s*([\s\S]*?)\s*<\/SYSTEM_MESSAGE>/u.exec(raw)
  const inner = match ? match[1]!.trim() : raw.trim()
  return inner.replace(/^\[Message\][^\n]*content=/u, '').trim()
}

export async function readAntigravityTranscriptTail(
  filePath: string,
  options: TailReadOptions = {},
): Promise<TailReadResult> {
  const limit = Math.max(1, Math.min(MAX_TURN_LIMIT, options.limit ?? DEFAULT_TURN_LIMIT))
  const beforeOffset = parseBeforeCursorOffset(options.beforeCursor)
  const maxBytes = options.maxSerializedBytes ?? DEFAULT_MAX_SERIALIZED_BYTES

  const collected: JsonLineWithOffsets[] = []
  let userTurnsSeen = 0
  let detectedModelId: string | undefined

  const scan = await scanJsonLinesBackward(filePath, {
    ...(beforeOffset !== undefined ? { beforeOffset } : {}),
    shouldSkipRawLine: buf => buf.length > 8192 && buf.includes(Buffer.from('"type": "GENERIC"')),
    onRecord(entry) {
      const { record } = entry
      const stepType = asStr(record.type)
      if (!detectedModelId && typeof record.model === 'string' && record.model.trim()) {
        detectedModelId = record.model.trim()
      }
      if (stepType === 'GENERIC') return 'continue'
      collected.push(entry)
      if (stepType === 'USER_INPUT') {
        userTurnsSeen += 1
        if (userTurnsSeen >= limit + 1) return 'stop'
      }
      return 'continue'
    },
  })

  collected.reverse()

  const anchored: AnchoredTurn[] = []
  let current: {
    id: string
    startOffset: number
    state: CordisXTurnProjection['state']
    items: CordisXTaskContentItem[]
  } | undefined
  let detectedTitle: string | undefined

  for (const { record, startOffset } of collected) {
    const stepType = asStr(record.type)
    const stepIdx = typeof record.step_index === 'number' ? record.step_index : startOffset
    if (stepType === 'USER_INPUT') {
      const text = cleanAntigravityUserContent(asStr(record.content) ?? '')
      if (!text) continue
      if (!detectedTitle) detectedTitle = text.split('\n')[0]?.slice(0, 100)
      current = {
        id: `agy-turn-${stepIdx}`,
        startOffset,
        state: 'completed',
        items: [{ id: `agy-user-${stepIdx}`, kind: 'user-message', text }],
      }
      anchored.push({ startOffset, turn: current })
    } else if (stepType === 'SYSTEM_MESSAGE' && userTurnsSeen === 0 && !current) {
      const text = cleanAntigravitySystemFallback(asStr(record.content) ?? '')
      if (!text) continue
      current = {
        id: `agy-turn-${stepIdx}`,
        startOffset,
        state: 'completed',
        items: [{ id: `agy-sys-${stepIdx}`, kind: 'user-message', text }],
      }
      anchored.push({ startOffset, turn: current })
    } else if (stepType === 'PLANNER_RESPONSE') {
      if (!current) {
        current = { id: `agy-turn-${stepIdx}`, startOffset, state: 'completed', items: [] }
        anchored.push({ startOffset, turn: current })
      }
      const thinking = asStr(record.thinking)
      if (thinking) {
        current.items.push({ id: `agy-think-${stepIdx}`, kind: 'reasoning', text: thinking })
      }
      if (Array.isArray(record.tool_calls)) {
        record.tool_calls.forEach((tc, idx) => {
          const tcObj = asObj(tc)
          const name = asStr(tcObj?.name) ?? 'tool'
          const rawArgs = tcObj?.arguments ?? tcObj?.args ?? tcObj?.input
          const rawOutput = tcObj?.output ?? tcObj?.result
          const mcpApp = extractMcpAppToolHint({
            serverName: tcObj?.server,
            rawName: name,
            arguments: rawArgs,
          })
          const detailText = formatToolCallText({
            arguments: rawArgs,
            output: rawOutput,
            maxArgsChars: MAX_TRANSCRIPT_TOOL_ARGS_CHARS,
            maxOutputChars: MAX_TRANSCRIPT_TOOL_OUTPUT_CHARS,
          })
          current!.items.push({
            id: `agy-tool-${stepIdx}-${idx}`,
            kind: 'tool',
            text: detailText ?? name,
            activity: makeToolActivity(name, 'completed'),
            ...(mcpApp ? { mcpApp } : {}),
          })
        })
      }
      const content = asStr(record.content)
      if (content && content.trim()) {
        current.items.push({ id: `agy-msg-${stepIdx}`, kind: 'assistant-message', text: content })
      }
      if (record.status && record.status !== 'DONE') {
        current.state = 'in-progress'
      }
    } else if (stepType === 'ERROR_MESSAGE' && current) {
      const errText = asStr(record.error) ?? asStr(record.content)
      if (errText) {
        current.items.push({ id: `agy-err-${stepIdx}`, kind: 'assistant-message', text: `⚠️ ${errText}` })
      }
    }
  }

  const nonEmpty = anchored.filter(a => a.turn.items.length > 0)
  const fitted = fitAnchoredTurnsToBudget(nonEmpty, limit, !scan.reachedBeginning, maxBytes)
  return {
    ...fitted,
    ...(detectedModelId ? { detectedModelId } : {}),
    ...(detectedTitle ? { detectedTitle } : {}),
  }
}

const CLAUDE_SKIP_MARKERS = [
  Buffer.from('"api-request-blob"'),
  Buffer.from('"api-request-shape"'),
  Buffer.from('"file-history-snapshot"'),
]

function extractClaudeUserText(record: Record<string, unknown>): string | undefined {
  if (record.type !== 'user' || record.isSidechain === true) return undefined
  const message = asObj(record.message)
  if (!message) return undefined
  const content = message.content
  let raw: string | undefined
  if (typeof content === 'string') {
    raw = content
  } else if (Array.isArray(content)) {
    const texts: string[] = []
    for (const part of content) {
      const obj = asObj(part)
      if (obj?.type === 'text' && typeof obj.text === 'string') texts.push(obj.text)
    }
    if (texts.length > 0) raw = texts.join('\n')
  }
  if (!raw) return undefined
  const stripped = raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gu, '').trim()
  return stripped || undefined
}

interface ClaudeToolResultBlock {
  readonly toolUseId: string
  readonly content: unknown
  readonly isError: boolean
}

function extractClaudeToolResults(record: Record<string, unknown>): readonly ClaudeToolResultBlock[] {
  if (record.type !== 'user' || record.isSidechain === true) return []
  const message = asObj(record.message)
  if (!message || !Array.isArray(message.content)) return []
  const out: ClaudeToolResultBlock[] = []
  for (const part of message.content) {
    const obj = asObj(part)
    if (obj?.type !== 'tool_result') continue
    const toolUseId = asStr(obj.tool_use_id)
    if (!toolUseId) continue
    out.push({ toolUseId, content: obj.content, isError: obj.is_error === true })
  }
  return out
}

export async function readClaudeTranscriptTail(
  filePath: string,
  options: TailReadOptions = {},
): Promise<TailReadResult> {
  const limit = Math.max(1, Math.min(MAX_TURN_LIMIT, options.limit ?? DEFAULT_TURN_LIMIT))
  const beforeOffset = parseBeforeCursorOffset(options.beforeCursor)
  const maxBytes = options.maxSerializedBytes ?? DEFAULT_MAX_SERIALIZED_BYTES

  const collected: JsonLineWithOffsets[] = []
  let userTurnsSeen = 0
  let detectedModelId: string | undefined
  let detectedCwd: string | undefined
  let detectedTitle: string | undefined

  const scan = await scanJsonLinesBackward(filePath, {
    ...(beforeOffset !== undefined ? { beforeOffset } : {}),
    shouldSkipRawLine: buf => buf.length > 4096 && CLAUDE_SKIP_MARKERS.some(m => buf.includes(m)),
    onRecord(entry) {
      const { record } = entry
      if (record.isSidechain === true) return 'continue'
      if (!detectedCwd && typeof record.cwd === 'string' && record.cwd.startsWith('/')) {
        detectedCwd = record.cwd
      }
      if (!detectedTitle && record.type === 'custom-title' && typeof record.customTitle === 'string') {
        detectedTitle = record.customTitle.trim() || undefined
      }
      const type = record.type
      if (type === 'assistant') {
        const msg = asObj(record.message)
        if (!detectedModelId && typeof msg?.model === 'string') detectedModelId = msg.model
        collected.push(entry)
      } else if (type === 'user') {
        if (extractClaudeUserText(record)) {
          collected.push(entry)
          userTurnsSeen += 1
          if (userTurnsSeen >= limit + 1) return 'stop'
        } else if (extractClaudeToolResults(record).length > 0) {
          collected.push(entry)
        }
      }
      return 'continue'
    },
  })

  collected.reverse()
  const anchored: AnchoredTurn[] = []
  let current: {
    id: string
    startOffset: number
    state: CordisXTurnProjection['state']
    items: CordisXTaskContentItem[]
  } | undefined
  const claudeToolItemsById = new Map<
    string,
    { turn: NonNullable<typeof current>; itemIndex: number; rawName: string }
  >()

  for (const { record, startOffset } of collected) {
    const uuid = asStr(record.uuid) ?? String(startOffset)
    if (record.type === 'user') {
      const toolResults = extractClaudeToolResults(record)
      for (const result of toolResults) {
        const linked = claudeToolItemsById.get(result.toolUseId)
        if (!linked) continue
        const existing = linked.turn.items[linked.itemIndex]
        if (!existing) continue
        const updatedText = appendToolCallOutput(
          existing.text,
          linked.rawName,
          result.content,
          MAX_TRANSCRIPT_TOOL_OUTPUT_CHARS,
        )
        linked.turn.items[linked.itemIndex] = {
          ...existing,
          ...(updatedText !== undefined ? { text: updatedText } : {}),
          ...(result.isError ? { activity: makeToolActivity(linked.rawName, 'failed') } : {}),
        }
      }
      const text = extractClaudeUserText(record)
      if (!text) continue
      current = {
        id: `claude-turn-${uuid}`,
        startOffset,
        state: 'completed',
        items: [{ id: `claude-user-${uuid}`, kind: 'user-message', text }],
      }
      anchored.push({ startOffset, turn: current })
    } else if (record.type === 'assistant') {
      if (!current) {
        current = { id: `claude-turn-${uuid}`, startOffset, state: 'completed', items: [] }
        anchored.push({ startOffset, turn: current })
      }
      const msg = asObj(record.message)
      const content = msg?.content
      if (Array.isArray(content)) {
        content.forEach((part, idx) => {
          const block = asObj(part)
          if (!block) return
          if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
            current!.items.push({ id: `claude-think-${uuid}-${idx}`, kind: 'reasoning', text: block.thinking })
          } else if (block.type === 'tool_use') {
            const name = asStr(block.name) ?? 'tool'
            const toolId = asStr(block.id) ?? `claude-tool-${uuid}-${idx}`
            const mcpApp = extractMcpAppToolHint({ rawName: name, arguments: block.input })
            const detailText = formatToolCallText({
              arguments: block.input,
              maxArgsChars: MAX_TRANSCRIPT_TOOL_ARGS_CHARS,
            })
            const itemIndex = current!.items.length
            current!.items.push({
              id: toolId,
              kind: 'tool',
              text: detailText ?? name,
              activity: makeToolActivity(name, 'completed'),
              ...(mcpApp ? { mcpApp } : {}),
            })
            claudeToolItemsById.set(toolId, { turn: current!, itemIndex, rawName: name })
          } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            current!.items.push({ id: `claude-msg-${uuid}-${idx}`, kind: 'assistant-message', text: block.text })
          }
        })
      }
    }
  }

  const nonEmpty = anchored.filter(a => a.turn.items.length > 0)
  const fitted = fitAnchoredTurnsToBudget(nonEmpty, limit, !scan.reachedBeginning, maxBytes)
  return {
    ...fitted,
    ...(detectedModelId ? { detectedModelId } : {}),
    ...(detectedCwd ? { detectedCwd } : {}),
    ...(detectedTitle ? { detectedTitle } : {}),
  }
}

export async function readAidenSessionTail(
  dirOrFilePath: string,
  options: TailReadOptions = {},
): Promise<TailReadResult> {
  const limit = Math.max(1, Math.min(MAX_TURN_LIMIT, options.limit ?? DEFAULT_TURN_LIMIT))
  const allTurns: CordisXTurnProjection[] = []
  let detectedModelId: string | undefined
  let detectedTitle: string | undefined

  const promptsPath = dirOrFilePath.endsWith('.json') ? dirOrFilePath : path.join(dirOrFilePath, 'prompts.json')
  try {
    const raw = JSON.parse(await readFile(promptsPath, 'utf8')) as unknown
    const groups = Array.isArray(raw) ? raw : []
    for (const group of groups) {
      const g = asObj(group)
      if (!detectedModelId && typeof g?.model_name === 'string') detectedModelId = g.model_name
      const prompts = Array.isArray(g?.prompts) ? g.prompts : []
      let current: { id: string; state: CordisXTurnProjection['state']; items: CordisXTaskContentItem[] } | undefined
      const aidenToolItemsById = new Map<
        string,
        { turn: NonNullable<typeof current>; itemIndex: number; rawName: string }
      >()
      for (const p of prompts) {
        const msg = asObj(p)
        const role = asStr(msg?.role)
        const id = asStr(msg?.id) ?? `aiden-${allTurns.length}`
        const content = (asStr(msg?.content) ?? '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gu, '').trim()
        if (role === 'human' || role === 'user') {
          if (!content) continue
          if (!detectedTitle) detectedTitle = content.split('\n')[0]?.slice(0, 100)
          current = {
            id: `aiden-turn-${id}`,
            state: 'completed',
            items: [{ id: `aiden-user-${id}`, kind: 'user-message', text: content }],
          }
          allTurns.push(current)
        } else if (role === 'ai' || role === 'assistant') {
          const toolCalls = Array.isArray(msg?.tool_calls) ? msg.tool_calls : []
          const structuredToolCalls = toolCalls
            .map(entry => asObj(entry))
            .filter((entry): entry is Record<string, unknown> => entry !== undefined)
          if (!content && structuredToolCalls.length === 0) continue
          if (!current) {
            current = { id: `aiden-turn-${id}`, state: 'completed', items: [] }
            allTurns.push(current)
          }
          structuredToolCalls.forEach((tc, idx) => {
            const fn = asObj(tc.function)
            const name = asStr(tc.name) ?? asStr(fn?.name) ?? 'tool'
            const callId = asStr(tc.id) ?? asStr(tc.call_id) ?? `aiden-tool-${id}-${idx}`
            const detailText = formatToolCallText({
              arguments: tc.arguments ?? tc.args ?? tc.input ?? fn?.arguments,
              output: tc.output ?? tc.result,
              maxArgsChars: MAX_TRANSCRIPT_TOOL_ARGS_CHARS,
              maxOutputChars: MAX_TRANSCRIPT_TOOL_OUTPUT_CHARS,
            })
            const itemIndex = current!.items.length
            current!.items.push({
              id: callId,
              kind: 'tool',
              text: detailText ?? name,
              activity: makeToolActivity(name, 'completed'),
            })
            aidenToolItemsById.set(callId, { turn: current!, itemIndex, rawName: name })
          })
          if (content) {
            current.items.push({ id: `aiden-ai-${id}`, kind: 'assistant-message', text: content })
          }
        } else if (role === 'tool') {
          const callId = asStr(msg?.tool_call_id) ?? asStr(msg?.call_id)
          const linked = callId ? aidenToolItemsById.get(callId) : undefined
          if (linked) {
            const existing = linked.turn.items[linked.itemIndex]
            if (existing) {
              const updatedText = appendToolCallOutput(
                existing.text,
                linked.rawName,
                msg?.output ?? msg?.content,
                MAX_TRANSCRIPT_TOOL_OUTPUT_CHARS,
              )
              if (updatedText !== undefined && updatedText !== existing.text) {
                linked.turn.items[linked.itemIndex] = { ...existing, text: updatedText }
              }
            }
          }
        }
      }
    }
  } catch {
    // Fall back to Aiden task-*.json directory if prompts.json is absent.
    try {
      const files = (await readdir(dirOrFilePath)).filter(name => /^task-\d+\.json$/u.test(name)).sort()
      for (const file of files) {
        const task = asObj(JSON.parse(await readFile(path.join(dirOrFilePath, file), 'utf8')))
        if (!task) continue
        const subject = asStr(task.subject)
        const desc = asStr(task.description)
        if (!subject && !desc) continue
        if (!detectedTitle && subject) detectedTitle = subject
        const id = asStr(task.id) ?? file
        allTurns.push({
          id: `aiden-task-${id}`,
          state: task.status === 'in_progress' ? 'in-progress' : 'completed',
          items: [
            ...(subject ? [{ id: `aiden-subj-${id}`, kind: 'user-message' as const, text: subject }] : []),
            ...(desc ? [{ id: `aiden-desc-${id}`, kind: 'assistant-message' as const, text: desc }] : []),
          ],
        })
      }
    } catch {
      // Empty / unreadable Aiden task directory.
    }
  }

  const endIdx = parseBeforeCursorIndex(options.beforeCursor) ?? allTurns.length
  const clampedEnd = Math.max(0, Math.min(allTurns.length, endIdx))
  const startIdx = Math.max(0, clampedEnd - limit)
  const slice = allTurns.slice(startIdx, clampedEnd).map(sanitizeTurn)
  const hasOlderTurns = startIdx > 0
  return {
    turns: slice,
    hasOlderTurns,
    ...(hasOlderTurns ? { nextBeforeCursor: `v1:turn:${startIdx}` } : {}),
    totalTurnCount: allTurns.length,
    ...(detectedModelId ? { detectedModelId } : {}),
    ...(detectedTitle ? { detectedTitle } : {}),
  }
}

export async function readTranscriptTail(
  format: LocalTranscriptFormat,
  transcriptPath: string,
  options: TailReadOptions = {},
): Promise<TailReadResult> {
  switch (format) {
    case 'codex-rollout':
      return await readCodexRolloutTail(transcriptPath, options)
    case 'agy-transcript':
      return await readAntigravityTranscriptTail(transcriptPath, options)
    case 'claude-jsonl':
      return await readClaudeTranscriptTail(transcriptPath, options)
    case 'aiden-dir':
      return await readAidenSessionTail(transcriptPath, options)
  }
}
