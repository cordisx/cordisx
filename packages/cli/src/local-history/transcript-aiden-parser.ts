import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import type { CordisXTaskContentItem, CordisXTurnProjection } from '../platform-contracts.js'
import { appendToolCallOutput, formatToolCallText } from '../providers/tool-call-projection.js'
import {
  asObj,
  asStr,
  DEFAULT_TURN_LIMIT,
  makeToolActivity,
  MAX_TURN_LIMIT,
  parseBeforeCursorIndex,
  sanitizeTurn,
} from './transcript-parser-common.js'
import {
  buildTimingFields,
  extractNormalizedUsage,
  extractRecordTiming,
  normalizeIsoTimestamp,
  TokenUsageAccumulator,
  TurnTimingTracker,
} from './transcript-telemetry.js'
import type { TailReadOptions, TailReadResult } from './types.js'

const MAX_TRANSCRIPT_TOOL_ARGS_CHARS = 12 * 1024
const MAX_TRANSCRIPT_TOOL_OUTPUT_CHARS = 8 * 1024

interface WorkingAidenTurn {
  id: string
  state: CordisXTurnProjection['state']
  items: CordisXTaskContentItem[]
  timing: TurnTimingTracker
  usage: TokenUsageAccumulator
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
      const groupUsage = extractNormalizedUsage(g?.usage ?? g?.token_usage)
      const prompts = Array.isArray(g?.prompts) ? g.prompts : []
      const groupTurns: WorkingAidenTurn[] = []
      let current: WorkingAidenTurn | undefined
      const aidenToolItemsById = new Map<
        string,
        { turn: WorkingAidenTurn; itemIndex: number; rawName: string }
      >()
      for (const p of prompts) {
        const msg = asObj(p)
        const role = asStr(msg?.role)
        const id = asStr(msg?.id) ?? `aiden-${allTurns.length + groupTurns.length}`
        const content = (asStr(msg?.content) ?? '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gu, '').trim()
        const msgTiming = extractRecordTiming(msg)
        const msgUsage = extractNormalizedUsage(msg?.usage ?? msg?.token_usage)
        if (role === 'human' || role === 'user') {
          if (!content) continue
          if (!detectedTitle) detectedTitle = content.split('\n')[0]?.slice(0, 100)
          current = {
            id: `aiden-turn-${id}`,
            state: 'completed',
            items: [{ id: `aiden-user-${id}`, kind: 'user-message', text: content, ...msgTiming }],
            timing: new TurnTimingTracker(),
            usage: new TokenUsageAccumulator(),
          }
          current.timing.record(msgTiming.startedAt)
          current.timing.record(msgTiming.completedAt)
          current.usage.add(msgUsage)
          groupTurns.push(current)
        } else if (role === 'ai' || role === 'assistant') {
          const toolCalls = Array.isArray(msg?.tool_calls) ? msg.tool_calls : []
          const structuredToolCalls = toolCalls
            .map(entry => asObj(entry))
            .filter((entry): entry is Record<string, unknown> => entry !== undefined)
          if (!content && structuredToolCalls.length === 0) continue
          if (!current) {
            current = {
              id: `aiden-turn-${id}`,
              state: 'completed',
              items: [],
              timing: new TurnTimingTracker(),
              usage: new TokenUsageAccumulator(),
            }
            groupTurns.push(current)
          }
          current.timing.record(msgTiming.startedAt)
          current.timing.record(msgTiming.completedAt)
          current.usage.add(msgUsage)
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
            const tcTiming = extractRecordTiming(tc, msgTiming.startedAt)
            current!.timing.record(tcTiming.completedAt)
            const itemIndex = current!.items.length
            current!.items.push({
              id: callId,
              kind: 'tool',
              text: detailText ?? name,
              activity: makeToolActivity(name, 'completed'),
              ...tcTiming,
            })
            aidenToolItemsById.set(callId, { turn: current!, itemIndex, rawName: name })
          })
          if (content) {
            current.items.push({ id: `aiden-ai-${id}`, kind: 'assistant-message', text: content, ...msgTiming })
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
              const completedTs = msgTiming.completedAt ?? msgTiming.startedAt ?? normalizeIsoTimestamp(msg?.timestamp)
              const updatedTiming = completedTs ? buildTimingFields(existing.startedAt, completedTs) : {}
              if (completedTs) linked.turn.timing.record(completedTs)
              linked.turn.items[linked.itemIndex] = {
                ...existing,
                ...(updatedText !== undefined ? { text: updatedText } : {}),
                ...updatedTiming,
              }
            }
          }
        }
      }
      if (groupUsage && groupTurns.length > 0 && !groupTurns.some(t => t.usage.finalize())) {
        groupTurns.at(-1)!.usage.add(groupUsage)
      }
      for (const t of groupTurns) {
        const timing = t.timing.finalize()
        const usage = t.usage.finalize()
        allTurns.push({
          id: t.id,
          state: t.state,
          items: t.items,
          ...timing,
          ...(usage ? { usage } : {}),
        })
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
        const timing = extractRecordTiming(task)
        const usage = extractNormalizedUsage(task.usage ?? task.token_usage)
        allTurns.push({
          id: `aiden-task-${id}`,
          state: task.status === 'in_progress' ? 'in-progress' : 'completed',
          items: [
            ...(subject ? [{ id: `aiden-subj-${id}`, kind: 'user-message' as const, text: subject }] : []),
            ...(desc ? [{ id: `aiden-desc-${id}`, kind: 'assistant-message' as const, text: desc }] : []),
          ],
          ...timing,
          ...(usage ? { usage } : {}),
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
