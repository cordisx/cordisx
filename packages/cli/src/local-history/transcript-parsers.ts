import type { CordisXTaskContentItem, CordisXTokenUsage, CordisXTurnProjection } from '../platform-contracts.js'
import { extractMcpAppToolHint } from '../platform-mcp-apps.js'
import { appendToolCallOutput, formatToolCallText } from '../providers/tool-call-projection.js'
import { type JsonLineWithOffsets, scanJsonLinesBackward } from './jsonl-tail-scanner.js'
import { readAidenSessionTail } from './transcript-aiden-parser.js'
import {
  type Activity,
  type AnchoredTurn,
  asObj,
  asStr,
  DEFAULT_MAX_SERIALIZED_BYTES,
  DEFAULT_TURN_LIMIT,
  fitAnchoredTurnsToBudget,
  makeCompactionActivity,
  makeToolActivity,
  MAX_TURN_LIMIT,
  parseBeforeCursorIndex,
  parseBeforeCursorOffset,
} from './transcript-parser-common.js'
import {
  buildTimingFields,
  type ClaudeToolResultTiming,
  CodexTokenDeltaTracker,
  extractAntigravityUsage,
  extractClaudeMessageUsage,
  extractClaudeToolResults,
  extractFastCodexToolOutputTiming,
  extractRecordTiming,
  mergeClaudeMessageUsage,
  normalizeIsoTimestamp,
  TokenUsageAccumulator,
  TurnTimingTracker,
} from './transcript-telemetry.js'
import type { LocalTranscriptFormat, TailReadOptions, TailReadResult } from './types.js'

const MAX_TRANSCRIPT_TOOL_ARGS_CHARS = 12 * 1024
const MAX_TRANSCRIPT_TOOL_OUTPUT_CHARS = 8 * 1024
const MAX_CODEX_TOOL_OUTPUT_LINE_BYTES = 256 * 1024

export { parseBeforeCursorIndex, parseBeforeCursorOffset, readAidenSessionTail }

const CODEX_ALWAYS_SKIP_MARKERS = [
  Buffer.from('"world_state"'),
  Buffer.from('"additional_tools"'),
]

const CODEX_TOOL_OUTPUT_MARKERS = [
  Buffer.from('"custom_tool_call_output"'),
  Buffer.from('"function_call_output"'),
]

function createCodexRawLineSkipper(skippedToolOutputTimes: Map<string, string>): (buf: Buffer) => boolean {
  return buf => {
    if (buf.length < 8192) return false
    if (CODEX_ALWAYS_SKIP_MARKERS.some(marker => buf.includes(marker))) return true
    if (
      buf.length >= MAX_CODEX_TOOL_OUTPUT_LINE_BYTES
      && CODEX_TOOL_OUTPUT_MARKERS.some(marker => buf.includes(marker))
    ) {
      const timing = extractFastCodexToolOutputTiming(buf)
      if (timing) skippedToolOutputTimes.set(timing.callId, timing.timestamp)
      return true
    }
    return false
  }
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
  const skippedToolOutputTimes = new Map<string, string>()
  let taskStartedSeen = 0
  let fallbackUserMessagesSeen = 0
  let detectedModelId: string | undefined
  let detectedCwd: string | undefined

  const scan = await scanJsonLinesBackward(filePath, {
    ...(beforeOffset !== undefined ? { beforeOffset } : {}),
    shouldSkipRawLine: createCodexRawLineSkipper(skippedToolOutputTimes),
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
    timing: TurnTimingTracker
    usage: TokenUsageAccumulator
  }

  const turns: WorkingCodexTurn[] = []
  const turnsById = new Map<string, WorkingCodexTurn>()
  const toolItemsByCallId = new Map<string, { turn: WorkingCodexTurn; itemIndex: number; rawName: string }>()
  const tokenTracker = new CodexTokenDeltaTracker()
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
      timing: new TurnTimingTracker(),
      usage: new TokenUsageAccumulator(),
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
    const recordTs = normalizeIsoTimestamp(record.timestamp)

    if (type === 'event_msg') {
      const pt = payload.type
      const turnId = asStr(payload.turn_id) ?? asStr(payload.root_turn_id)
      if (pt === 'token_count') {
        const delta = tokenTracker.consume(payload)
        const target = turnId ? ensureTurn(turnId, startOffset) : currentTurn
        if (delta && target) {
          target.usage.add(delta)
          target.timing.record(recordTs)
        }
      } else if (pt === 'task_started') {
        const t = ensureTurn(turnId ?? `turn-${startOffset}`, startOffset)
        t.state = 'in-progress'
        t.timing.record(recordTs)
      } else if (pt === 'task_complete') {
        const t = ensureTurn(turnId, startOffset)
        t.state = 'completed'
        t.timing.record(recordTs)
        const lastMsg = asStr(payload.last_agent_message)
        if (lastMsg && !t.items.some(i => i.kind === 'assistant-message')) {
          t.items.push({
            id: `${t.id}-final`,
            kind: 'assistant-message',
            text: lastMsg,
            ...(recordTs ? { startedAt: recordTs } : {}),
          })
          t.seenAssistantTexts.add(lastMsg.trim())
        }
      } else if (pt === 'turn_aborted') {
        const t = ensureTurn(turnId, startOffset)
        t.state = 'interrupted'
        t.timing.record(recordTs)
      } else if (pt === 'context_compacted' || pt === 'compacted') {
        const t = ensureTurn(turnId, startOffset)
        t.timing.record(recordTs)
        t.items.push({
          id: `compact-${startOffset}`,
          kind: 'unknown',
          activity: makeCompactionActivity(),
          ...(recordTs ? { startedAt: recordTs } : {}),
        })
      } else if (pt === 'user_message' && typeof payload.message === 'string' && payload.message.trim()) {
        const t = currentTurn && currentTurn.items.length === 0
          ? currentTurn
          : ensureTurn(turnId ?? `turn-${startOffset}`, startOffset)
        t.timing.record(recordTs)
        const text = payload.message
        if (!t.seenUserTexts.has(text.trim())) {
          t.seenUserTexts.add(text.trim())
          t.items.push({
            id: `user-${startOffset}`,
            kind: 'user-message',
            text,
            ...(recordTs ? { startedAt: recordTs } : {}),
          })
        }
      } else if (pt === 'agent_message' && typeof payload.message === 'string' && payload.message.trim()) {
        const t = ensureTurn(turnId, startOffset)
        t.timing.record(recordTs)
        const text = payload.message
        if (!t.seenAssistantTexts.has(text.trim())) {
          t.seenAssistantTexts.add(text.trim())
          t.items.push({
            id: `agent-${startOffset}`,
            kind: 'assistant-message',
            text,
            ...(recordTs ? { startedAt: recordTs } : {}),
          })
        }
      } else if (pt === 'item_completed') {
        const item = asObj(payload.item)
        if (!item) continue
        const t = ensureTurn(turnId, startOffset)
        t.timing.record(recordTs)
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
              ...(recordTs ? { startedAt: recordTs } : {}),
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
            t.items.push({
              id: itemId,
              kind: 'assistant-message',
              text,
              ...(recordTs ? { startedAt: recordTs } : {}),
            })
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
          t.timing.record(recordTs)
          if (!t.seenItemIds.has(itemId) && !t.seenUserTexts.has(text.trim())) {
            t.seenItemIds.add(itemId)
            t.seenUserTexts.add(text.trim())
            t.items.push({
              id: itemId,
              kind: 'user-message',
              text,
              ...(recordTs ? { startedAt: recordTs } : {}),
            })
          }
        } else if (role === 'assistant') {
          const text = extractCodexContentText(payload.content)
          if (!text) continue
          const t = ensureTurn(metaTurnId, startOffset)
          t.timing.record(recordTs)
          if (!t.seenItemIds.has(itemId) && !t.seenAssistantTexts.has(text.trim())) {
            t.seenItemIds.add(itemId)
            t.seenAssistantTexts.add(text.trim())
            t.items.push({
              id: itemId,
              kind: 'assistant-message',
              text,
              ...(recordTs ? { startedAt: recordTs } : {}),
            })
          }
        }
      } else if (pt === 'reasoning') {
        const summaryText = extractCodexContentText(payload.summary)
        if (!summaryText) continue
        const t = ensureTurn(metaTurnId, startOffset)
        t.timing.record(recordTs)
        const itemId = asStr(payload.id) ?? `rs-${startOffset}`
        if (!t.seenItemIds.has(itemId)) {
          t.seenItemIds.add(itemId)
          t.items.push({
            id: itemId,
            kind: 'reasoning',
            text: summaryText,
            ...(recordTs ? { startedAt: recordTs } : {}),
          })
        }
      } else if (pt === 'function_call' || pt === 'custom_tool_call') {
        const t = ensureTurn(metaTurnId, startOffset)
        t.timing.record(recordTs)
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
          const skippedCompletedAt = callId ? skippedToolOutputTimes.get(callId) : undefined
          if (skippedCompletedAt) t.timing.record(skippedCompletedAt)
          const timingFields = buildTimingFields(recordTs, skippedCompletedAt)
          const itemIndex = t.items.length
          t.items.push({
            id: itemId,
            kind: 'tool',
            text: detailText ?? rawName,
            activity: makeToolActivity(rawName, skippedCompletedAt && state === 'in-progress' ? 'completed' : state),
            ...(mcpApp ? { mcpApp } : {}),
            ...timingFields,
          })
          if (callId) {
            toolItemsByCallId.set(callId, { turn: t, itemIndex, rawName })
          }
        }
      } else if (pt === 'function_call_output' || pt === 'custom_tool_call_output') {
        const callId = asStr(payload.call_id)
        const linked = callId ? toolItemsByCallId.get(callId) : undefined
        if (linked) {
          const existing = linked.turn.items[linked.itemIndex]
          if (existing) {
            const updatedText = appendToolCallOutput(
              existing.text,
              linked.rawName,
              payload.output,
              MAX_TRANSCRIPT_TOOL_OUTPUT_CHARS,
            )
            const updatedTiming = recordTs ? buildTimingFields(existing.startedAt, recordTs) : {}
            if (recordTs) linked.turn.timing.record(recordTs)
            linked.turn.items[linked.itemIndex] = {
              ...existing,
              ...(updatedText !== undefined ? { text: updatedText } : {}),
              ...updatedTiming,
              ...(recordTs && existing.activity?.state === 'in-progress'
                ? { activity: { ...existing.activity, state: 'completed' } }
                : {}),
            }
          }
        } else if (currentTurn && recordTs) {
          currentTurn.timing.record(recordTs)
        }
      }
    }
  }

  const nonEmptyAnchored: AnchoredTurn[] = turns
    .filter(t => t.items.length > 0)
    .map(t => {
      const timing = t.timing.finalize()
      const usage = t.usage.finalize()
      return {
        startOffset: t.startOffset,
        turn: {
          id: t.id,
          state: t.state,
          items: t.items,
          ...timing,
          ...(usage ? { usage } : {}),
        },
      }
    })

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

  interface WorkingAgyTurn {
    id: string
    startOffset: number
    state: CordisXTurnProjection['state']
    items: CordisXTaskContentItem[]
    timing: TurnTimingTracker
    usage: TokenUsageAccumulator
  }

  const workingTurns: WorkingAgyTurn[] = []
  let current: WorkingAgyTurn | undefined
  let detectedTitle: string | undefined

  const startAgyTurn = (id: string, startOffset: number): WorkingAgyTurn => {
    const turn: WorkingAgyTurn = {
      id,
      startOffset,
      state: 'completed',
      items: [],
      timing: new TurnTimingTracker(),
      usage: new TokenUsageAccumulator(),
    }
    workingTurns.push(turn)
    current = turn
    return turn
  }

  for (const { record, startOffset } of collected) {
    const stepType = asStr(record.type)
    const stepIdx = typeof record.step_index === 'number' ? record.step_index : startOffset
    const stepTs = normalizeIsoTimestamp(record.created_at ?? record.timestamp)
    if (stepType === 'USER_INPUT') {
      const text = cleanAntigravityUserContent(asStr(record.content) ?? '')
      if (!text) continue
      if (!detectedTitle) detectedTitle = text.split('\n')[0]?.slice(0, 100)
      const turn = startAgyTurn(`agy-turn-${stepIdx}`, startOffset)
      turn.timing.record(stepTs)
      turn.items.push({
        id: `agy-user-${stepIdx}`,
        kind: 'user-message',
        text,
        ...(stepTs ? { startedAt: stepTs } : {}),
      })
    } else if (stepType === 'SYSTEM_MESSAGE' && userTurnsSeen === 0 && !current) {
      const text = cleanAntigravitySystemFallback(asStr(record.content) ?? '')
      if (!text) continue
      const turn = startAgyTurn(`agy-turn-${stepIdx}`, startOffset)
      turn.timing.record(stepTs)
      turn.items.push({
        id: `agy-sys-${stepIdx}`,
        kind: 'user-message',
        text,
        ...(stepTs ? { startedAt: stepTs } : {}),
      })
    } else if (stepType === 'PLANNER_RESPONSE') {
      const turn = current ?? startAgyTurn(`agy-turn-${stepIdx}`, startOffset)
      turn.timing.record(stepTs)
      turn.usage.add(extractAntigravityUsage(record))
      const thinking = asStr(record.thinking)
      if (thinking) {
        turn.items.push({
          id: `agy-think-${stepIdx}`,
          kind: 'reasoning',
          text: thinking,
          ...(stepTs ? { startedAt: stepTs } : {}),
        })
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
          const tcTiming = extractRecordTiming(tcObj, stepTs)
          turn.timing.record(tcTiming.completedAt)
          turn.items.push({
            id: `agy-tool-${stepIdx}-${idx}`,
            kind: 'tool',
            text: detailText ?? name,
            activity: makeToolActivity(name, 'completed'),
            ...(mcpApp ? { mcpApp } : {}),
            ...tcTiming,
          })
        })
      }
      const content = asStr(record.content)
      if (content && content.trim()) {
        turn.items.push({
          id: `agy-msg-${stepIdx}`,
          kind: 'assistant-message',
          text: content,
          ...(stepTs ? { startedAt: stepTs } : {}),
        })
      }
      if (record.status && record.status !== 'DONE') {
        turn.state = 'in-progress'
      }
    } else if (stepType === 'ERROR_MESSAGE' && current) {
      current.timing.record(stepTs)
      const errText = asStr(record.error) ?? asStr(record.content)
      if (errText) {
        current.items.push({
          id: `agy-err-${stepIdx}`,
          kind: 'assistant-message',
          text: `⚠️ ${errText}`,
          ...(stepTs ? { startedAt: stepTs } : {}),
        })
      }
    }
  }

  const nonEmpty: AnchoredTurn[] = workingTurns
    .filter(t => t.items.length > 0)
    .map(t => {
      const timing = t.timing.finalize()
      const usage = t.usage.finalize()
      return {
        startOffset: t.startOffset,
        turn: {
          id: t.id,
          state: t.state,
          items: t.items,
          ...timing,
          ...(usage ? { usage } : {}),
        },
      }
    })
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

function extractClaudeToolResultBlocks(record: Record<string, unknown>): readonly ClaudeToolResultBlock[] {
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
  const toolResults = new Map<string, ClaudeToolResultTiming>()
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
        const resTimings = extractClaudeToolResults(record)
        for (const res of resTimings) {
          if (!toolResults.has(res.toolUseId)) toolResults.set(res.toolUseId, res)
        }
        if (extractClaudeUserText(record)) {
          collected.push(entry)
          userTurnsSeen += 1
          if (userTurnsSeen >= limit + 1) return 'stop'
        } else if (resTimings.length > 0) {
          collected.push(entry)
        }
      }
      return 'continue'
    },
  })

  collected.reverse()
  interface WorkingClaudeTurn {
    id: string
    startOffset: number
    state: CordisXTurnProjection['state']
    items: CordisXTaskContentItem[]
    timing: TurnTimingTracker
    usageByMessageId: Map<string, CordisXTokenUsage>
  }

  const workingTurns: WorkingClaudeTurn[] = []
  let current: WorkingClaudeTurn | undefined
  const claudeToolItemsById = new Map<
    string,
    { turn: WorkingClaudeTurn; itemIndex: number; rawName: string }
  >()

  const startClaudeTurn = (id: string, startOffset: number): WorkingClaudeTurn => {
    const turn: WorkingClaudeTurn = {
      id,
      startOffset,
      state: 'completed',
      items: [],
      timing: new TurnTimingTracker(),
      usageByMessageId: new Map(),
    }
    workingTurns.push(turn)
    current = turn
    return turn
  }

  for (const { record, startOffset } of collected) {
    const uuid = asStr(record.uuid) ?? String(startOffset)
    const recordTs = normalizeIsoTimestamp(record.timestamp)
    if (record.type === 'user') {
      const resultBlocks = extractClaudeToolResultBlocks(record)
      for (const result of resultBlocks) {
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
        const updatedTiming = recordTs ? buildTimingFields(existing.startedAt, recordTs) : {}
        if (recordTs) linked.turn.timing.record(recordTs)
        linked.turn.items[linked.itemIndex] = {
          ...existing,
          ...(updatedText !== undefined ? { text: updatedText } : {}),
          ...updatedTiming,
          ...(result.isError ? { activity: makeToolActivity(linked.rawName, 'failed') } : {}),
        }
      }
      const text = extractClaudeUserText(record)
      if (!text) continue
      const turn = startClaudeTurn(`claude-turn-${uuid}`, startOffset)
      turn.timing.record(recordTs)
      turn.items.push({
        id: `claude-user-${uuid}`,
        kind: 'user-message',
        text,
        ...(recordTs ? { startedAt: recordTs } : {}),
      })
    } else if (record.type === 'assistant') {
      const turn = current ?? startClaudeTurn(`claude-turn-${uuid}`, startOffset)
      turn.timing.record(recordTs)
      const msg = asObj(record.message)
      const msgUsage = extractClaudeMessageUsage(msg?.usage)
      if (msgUsage) {
        const msgKey = asStr(msg?.id) ?? uuid
        const prev = turn.usageByMessageId.get(msgKey)
        turn.usageByMessageId.set(msgKey, prev ? mergeClaudeMessageUsage(prev, msgUsage) : msgUsage)
      }
      const content = msg?.content
      if (Array.isArray(content)) {
        content.forEach((part, idx) => {
          const block = asObj(part)
          if (!block) return
          if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
            turn.items.push({
              id: `claude-think-${uuid}-${idx}`,
              kind: 'reasoning',
              text: block.thinking,
              ...(recordTs ? { startedAt: recordTs } : {}),
            })
          } else if (block.type === 'tool_use') {
            const name = asStr(block.name) ?? 'tool'
            const blockId = asStr(block.id)
            const toolId = blockId ?? `claude-tool-${uuid}-${idx}`
            const mcpApp = extractMcpAppToolHint({ rawName: name, arguments: block.input })
            const detailText = formatToolCallText({
              arguments: block.input,
              maxArgsChars: MAX_TRANSCRIPT_TOOL_ARGS_CHARS,
            })
            const res = blockId ? toolResults.get(blockId) : undefined
            const toolTiming = buildTimingFields(recordTs, res?.completedAt)
            if (res?.completedAt) turn.timing.record(res.completedAt)
            const itemIndex = turn.items.length
            turn.items.push({
              id: toolId,
              kind: 'tool',
              text: detailText ?? name,
              activity: makeToolActivity(name, res?.isError ? 'failed' : 'completed'),
              ...(mcpApp ? { mcpApp } : {}),
              ...toolTiming,
            })
            claudeToolItemsById.set(toolId, { turn, itemIndex, rawName: name })
          } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            turn.items.push({
              id: `claude-msg-${uuid}-${idx}`,
              kind: 'assistant-message',
              text: block.text,
              ...(recordTs ? { startedAt: recordTs } : {}),
            })
          }
        })
      }
    }
  }

  const nonEmpty: AnchoredTurn[] = workingTurns
    .filter(t => t.items.length > 0)
    .map(t => {
      const usageAcc = new TokenUsageAccumulator()
      for (const entry of t.usageByMessageId.values()) usageAcc.add(entry)
      const timing = t.timing.finalize()
      const usage = usageAcc.finalize()
      return {
        startOffset: t.startOffset,
        turn: {
          id: t.id,
          state: t.state,
          items: t.items,
          ...timing,
          ...(usage ? { usage } : {}),
        },
      }
    })
  const fitted = fitAnchoredTurnsToBudget(nonEmpty, limit, !scan.reachedBeginning, maxBytes)
  return {
    ...fitted,
    ...(detectedModelId ? { detectedModelId } : {}),
    ...(detectedCwd ? { detectedCwd } : {}),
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
