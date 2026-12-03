import type { CordisXTaskContentItem, CordisXTurnProjection } from '../contracts.js'
function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function turnState(value: unknown): CordisXTurnProjection['state'] {
  return value === 'inProgress'
    ? 'in-progress'
    : value === 'completed'
    ? 'completed'
    : value === 'interrupted'
    ? 'interrupted'
    : value === 'failed'
    ? 'failed'
    : 'unknown'
}

function textFromUserInput(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined
  const text = value.flatMap(item => {
    const input = object(item)
    return input?.type === 'text' && typeof input.text === 'string' ? [input.text] : []
  }).join('\n')
  return text === '' ? undefined : text
}

function projectItem(value: unknown, fallback: number): CordisXTaskContentItem {
  const item = object(value)
  const id = string(item?.id) ?? `unknown-${fallback}`
  switch (item?.type) {
    case 'userMessage': {
      const text = textFromUserInput(item.content)
      return { id, kind: 'user-message', ...(text === undefined ? {} : { text }) }
    }
    case 'agentMessage':
      return { id, kind: 'assistant-message', ...(typeof item.text === 'string' ? { text: item.text } : {}) }
    case 'reasoning': {
      const parts = [
        ...(Array.isArray(item.summary) ? item.summary : []),
        ...(Array.isArray(item.content) ? item.content : []),
      ]
        .filter((entry): entry is string => typeof entry === 'string')
      return { id, kind: 'reasoning', ...(parts.length === 0 ? {} : { text: parts.join('\n') }) }
    }
    case 'mcpToolCall':
    case 'dynamicToolCall':
    case 'fileChange':
    case 'webSearch': {
      const name =
        [item.server, item.tool].filter(value => typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/u.test(value))
          .join(' / ') || item.type
      const state =
        typeof item.status === 'string' && ['inProgress', 'completed', 'failed', 'declined'].includes(item.status)
          ? item.status
          : undefined
      return { id, kind: 'tool', text: [name, state].filter(Boolean).join(' · ') }
    }
    case 'commandExecution':
      return {
        id,
        kind: 'tool',
        ...(typeof item.aggregatedOutput === 'string'
          ? { text: item.aggregatedOutput }
          : typeof item.command === 'string'
          ? { text: item.command }
          : {}),
      }
    default:
      return { id, kind: 'unknown' }
  }
}

export function projectTurns(
  value: unknown,
  streams: (turn: string) => ReadonlyMap<string, string> | undefined = () => undefined,
): readonly CordisXTurnProjection[] {
  if (!Array.isArray(value)) return []
  return value.map((turnValue, index): CordisXTurnProjection => {
    const turn = object(turnValue)
    const items = Array.isArray(turn?.items) ? turn.items.map(projectItem) : []
    const id = string(turn?.id) ?? `unknown-${index}`
    const state = turnState(turn?.status)
    if (state === 'in-progress') {
      for (const [itemId, partial] of streams(id) ?? []) {
        const existing = items.findIndex(item => item.id === itemId)
        if (existing < 0) items.push({ id: itemId, kind: 'assistant-message', text: partial })
        else if (
          items[existing]?.kind === 'assistant-message' && partial.startsWith(items[existing]?.text ?? '')
        ) items[existing] = { id: itemId, kind: 'assistant-message', text: partial }
      }
    }
    return { id, state, items }
  })
}
