import type { CordisXTaskContentItem, CordisXTurnProjection } from '../platform-contracts.js'

export const DEFAULT_TURN_LIMIT = 30
export const MAX_TURN_LIMIT = 100
export const DEFAULT_MAX_SERIALIZED_BYTES = 340 * 1024
export const MAX_TRANSCRIPT_TOOL_ARGS_CHARS = 12 * 1024
export const MAX_TRANSCRIPT_TOOL_OUTPUT_CHARS = 8 * 1024
const MAX_SINGLE_ITEM_CHARS = 48 * 1024
export const MAX_ITEMS_PER_TURN = 192
const TRUNCATION_NOTICE = '\n\n… [单条消息较长，已截断展示]'

export type Activity = NonNullable<CordisXTaskContentItem['activity']>

export interface AnchoredTurn {
  readonly turn: CordisXTurnProjection
  readonly startOffset: number
}

export function asObj(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

export function asStr(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined
}

export function clampItemText(text: string, maxChars = MAX_SINGLE_ITEM_CHARS): string {
  if (text.length <= maxChars) return text
  return text.slice(0, maxChars) + TRUNCATION_NOTICE
}

export function makeToolActivity(name: string, state: Activity['state'] = 'completed'): Activity {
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

export function makeCompactionActivity(state: Activity['state'] = 'completed'): Activity {
  return {
    contract: 'cordisx.platform-history-activity/v1',
    schemaVersion: 1,
    kind: 'compaction',
    state,
  }
}

const COMPACTED_TYPE_MARKERS = [
  Buffer.from('"type":"compacted"'),
  Buffer.from('"type": "compacted"'),
]

const NON_COMPACTED_TYPE_MARKERS = [
  Buffer.from('"type":"world_state"'),
  Buffer.from('"type": "world_state"'),
  Buffer.from('"type":"response_item"'),
  Buffer.from('"type": "response_item"'),
  Buffer.from('"type":"event_msg"'),
  Buffer.from('"type": "event_msg"'),
]

/**
 * Identifies top-level Codex `type: "compacted"` JSONL lines in O(1) slice scans so
 * raw-line skippers never discard them when `replacement_history` embeds tool schemas/outputs.
 */
export function isCodexCompactedRawLine(buf: Buffer): boolean {
  const head = buf.length > 512 ? buf.subarray(0, 512) : buf
  if (NON_COMPACTED_TYPE_MARKERS.some(marker => head.includes(marker))) return false
  if (COMPACTED_TYPE_MARKERS.some(marker => head.includes(marker))) return true
  if (buf.length <= 512) return false
  const tail = buf.subarray(buf.length - 512)
  return COMPACTED_TYPE_MARKERS.some(marker => tail.includes(marker))
    && !NON_COMPACTED_TYPE_MARKERS.some(marker => tail.includes(marker))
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

/**
 * Selects up to `maxItems` items from a turn while preserving chronological order and
 * ensuring leading/recent user prompts, final assistant replies, and the most recent
 * intermediate tool/reasoning progress are never silently dropped.
 */
export function selectTurnItemsWithinLimit(
  items: readonly CordisXTaskContentItem[],
  maxItems: number,
): readonly CordisXTaskContentItem[] {
  if (maxItems <= 0) return []
  if (items.length <= maxItems) return items

  const selected = new Set<number>()
  const userIndices: number[] = []
  const assistantIndices: number[] = []
  const otherIndices: number[] = []

  for (let i = 0; i < items.length; i += 1) {
    const kind = items[i]!.kind
    if (kind === 'user-message') userIndices.push(i)
    else if (kind === 'assistant-message') assistantIndices.push(i)
    else otherIndices.push(i)
  }

  // Reserve user messages (all when <= half budget, otherwise first + newest).
  const maxUserSlots = Math.max(1, Math.floor(maxItems / 2))
  if (userIndices.length <= maxUserSlots) {
    for (const idx of userIndices) selected.add(idx)
  } else {
    selected.add(userIndices[0]!)
    for (let i = userIndices.length - 1; i >= 1 && selected.size < maxUserSlots; i -= 1) {
      selected.add(userIndices[i]!)
    }
  }

  // Reserve trailing assistant replies (newest / final reply first).
  for (let i = assistantIndices.length - 1; i >= 0 && selected.size < maxItems; i -= 1) {
    selected.add(assistantIndices[i]!)
  }

  // Fill remaining slots with the most recent (tail) tool/reasoning/unknown items.
  for (let i = otherIndices.length - 1; i >= 0 && selected.size < maxItems; i -= 1) {
    selected.add(otherIndices[i]!)
  }

  return [...selected].sort((a, b) => a - b).map(idx => items[idx]!)
}

export function sanitizeTurn(turn: CordisXTurnProjection): CordisXTurnProjection {
  const cappedItems = selectTurnItemsWithinLimit(turn.items, MAX_ITEMS_PER_TURN).map(item => ({
    ...item,
    ...(item.text !== undefined ? { text: clampItemText(item.text) } : {}),
  }))
  return { ...turn, items: cappedItems }
}

export function fitAnchoredTurnsToBudget(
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
      const aggressiveItems = selectTurnItemsWithinLimit(sanitized.items, 16).map(item => ({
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
