import { describe, expect, it } from 'vitest'
import {
  fitAnchoredTurnsToBudget,
  MAX_ITEMS_PER_TURN,
  sanitizeTurn,
  selectTurnItemsWithinLimit,
} from '../packages/cli/src/local-history/transcript-parser-common.js'
import type { CordisXTaskContentItem, CordisXTurnProjection } from '../packages/cli/src/platform-contracts.js'

function makeItem(
  idx: number,
  kind: CordisXTaskContentItem['kind'],
  text: string,
): CordisXTaskContentItem {
  return {
    id: `item-${idx}`,
    kind,
    text,
  }
}

describe('local-history turn tail preservation', () => {
  it('raises MAX_ITEMS_PER_TURN to 192', () => {
    expect(MAX_ITEMS_PER_TURN).toBe(192)
  })

  it('preserves leading user message, final assistant reply, newest tail items, and chronological order on a 250-item turn', () => {
    const items: CordisXTaskContentItem[] = [makeItem(0, 'user-message', 'Initial prompt')]
    for (let i = 1; i <= 248; i += 1) {
      items.push(makeItem(i, i % 2 === 0 ? 'reasoning' : 'tool', `Step ${i}`))
    }
    items.push(makeItem(249, 'assistant-message', 'Final reply'))

    const turn: CordisXTurnProjection = {
      id: 'turn-250',
      state: 'completed',
      items,
    }

    const sanitized = sanitizeTurn(turn)
    expect(sanitized.items).toHaveLength(192)
    expect(sanitized.items[0]?.id).toBe('item-0')
    expect(sanitized.items[0]?.text).toBe('Initial prompt')
    expect(sanitized.items.at(-1)?.id).toBe('item-249')
    expect(sanitized.items.at(-1)?.text).toBe('Final reply')

    // Oldest intermediate items (1..58) dropped; newest tail items (59..248) kept in order.
    const ids = sanitized.items.map(item => Number(item.id.replace('item-', '')))
    expect(ids[1]).toBe(59)
    expect(ids.at(-2)).toBe(248)
    for (let i = 1; i < ids.length; i += 1) {
      expect(ids[i]!).toBeGreaterThan(ids[i - 1]!)
    }
  })

  it('caps excessive user messages to first + newest while still preserving the final assistant reply', () => {
    const items: CordisXTaskContentItem[] = []
    for (let i = 0; i < 20; i += 1) {
      items.push(makeItem(i, 'user-message', `User ${i}`))
    }
    items.push(makeItem(20, 'tool', 'Tool 20'))
    items.push(makeItem(21, 'tool', 'Tool 21'))
    items.push(makeItem(22, 'assistant-message', 'Final answer'))

    const selected = selectTurnItemsWithinLimit(items, 12)
    // maxUserSlots = 6 (item-0 + items 15..19) + 2 tools (20..21) + 1 final assistant (22) = 9
    expect(selected).toHaveLength(9)
    // maxUserSlots = 6: first (0) + newest 5 user messages (15..19)
    expect(selected[0]?.id).toBe('item-0')
    expect(selected.filter(i => i.kind === 'user-message').map(i => i.id)).toEqual([
      'item-0',
      'item-15',
      'item-16',
      'item-17',
      'item-18',
      'item-19',
    ])
    // Trailing assistant reply and newest tools preserved in chronological order.
    expect(selected.at(-1)?.id).toBe('item-22')
    expect(selected.at(-2)?.id).toBe('item-21')
    expect(selected.at(-3)?.id).toBe('item-20')
  })

  it('preserves leading user message AND final assistant reply in fitAnchoredTurnsToBudget aggressive single-turn fallback', () => {
    const big = 'A'.repeat(20_000)
    const items: CordisXTaskContentItem[] = [makeItem(0, 'user-message', `Prompt: ${big}`)]
    for (let i = 1; i <= 40; i += 1) {
      items.push(makeItem(i, i % 3 === 0 ? 'reasoning' : 'tool', `Step ${i}: ${big}`))
    }
    items.push(makeItem(41, 'assistant-message', `Final reply: ${big}`))

    const turn: CordisXTurnProjection = {
      id: 'turn-huge',
      state: 'completed',
      items,
    }

    const result = fitAnchoredTurnsToBudget([{ turn, startOffset: 1024 }], 10, false, 64 * 1024)
    expect(result.turns).toHaveLength(1)
    const kept = result.turns[0]!.items
    expect(kept).toHaveLength(16)
    expect(kept[0]?.id).toBe('item-0')
    expect(kept[0]?.text?.startsWith('Prompt: ')).toBe(true)
    expect(kept.at(-1)?.id).toBe('item-41')
    expect(kept.at(-1)?.text?.startsWith('Final reply: ')).toBe(true)

    const ids = kept.map(item => Number(item.id.replace('item-', '')))
    expect(ids[1]).toBe(27)
    expect(ids.at(-2)).toBe(40)
    for (let i = 1; i < ids.length; i += 1) {
      expect(ids[i]!).toBeGreaterThan(ids[i - 1]!)
    }
  })

  it('preserves multiple trailing assistant replies chronologically before intermediate tools', () => {
    const items: CordisXTaskContentItem[] = [
      makeItem(0, 'user-message', 'Prompt'),
      makeItem(1, 'tool', 'Old tool 1'),
      makeItem(2, 'tool', 'Old tool 2'),
      makeItem(3, 'assistant-message', 'Interim reply'),
      makeItem(4, 'tool', 'Recent tool 4'),
      makeItem(5, 'assistant-message', 'Final reply'),
    ]

    const selected = selectTurnItemsWithinLimit(items, 4)
    expect(selected.map(i => i.id)).toEqual(['item-0', 'item-3', 'item-4', 'item-5'])
  })
})
