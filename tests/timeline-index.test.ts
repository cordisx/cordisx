import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readTaskWithLocalHistoryFallback } from '../packages/cli/src/cli/service-local-history-router.js'
import {
  buildTimelineIndexFromTurns,
  clearTimelineIndexCacheForTests,
  LocalMultiRuntimeHistoryCatalog,
  paginateInMemoryTurns,
  readAntigravityTranscriptTail,
  readClaudeTranscriptTail,
  readCodexRolloutTail,
  readTranscriptTimelineIndex,
  sanitizeTimelinePreview,
} from '../packages/cli/src/local-history/index.js'
import type { CordisXSessionProjection, CordisXTurnProjection } from '../packages/cli/src/platform-contracts.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  clearTimelineIndexCacheForTests()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

describe('timelineIndex extraction, sanitization, and O(1) cursor jump', () => {
  it('sanitizes envelopes, wrappers, whitespace, control characters, and surrogate pairs cleanly', () => {
    const wrapped = [
      '---',
      'schema: "@cordisx/message/2"',
      'kind: "inbound"',
      '---',
      'Line one\n\tline two\u0007   line three',
    ].join('\n')
    expect(sanitizeTimelinePreview(wrapped)).toBe('Line one line two line three')

    const agyWrapped =
      '<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA><USER_REQUEST>\nFix timeline jump\n</USER_REQUEST>'
    expect(sanitizeTimelinePreview(agyWrapped)).toBe('Fix timeline jump')

    const longEmoji = '🚀'.repeat(60)
    const truncated = sanitizeTimelinePreview(longEmoji, 20)
    expect(truncated.endsWith('…')).toBe(true)
    expect(truncated.length).toBeLessThanOrEqual(20)
    // Ensure no unpaired high surrogate at the end before ellipsis.
    const beforeEllipsis = truncated.charCodeAt(truncated.length - 2)
    expect(beforeEllipsis < 0xd800 || beforeEllipsis > 0xdbff).toBe(true)
  })

  it('extracts full 120-turn Codex rollout timelineIndex and seeks directly to turn #10 in one tail read', async () => {
    const root = await makeTempDir('cx-codex-idx-')
    const rolloutPath = path.join(root, 'sessions/2026/12/12/rollout-2026-12-12T10-00-00-sess-120.jsonl')
    await mkdir(path.dirname(rolloutPath), { recursive: true })

    const lines: string[] = [
      JSON.stringify({
        timestamp: '2026-12-12T02:00:00.000Z',
        type: 'session_meta',
        payload: { session_id: 'sess-120', cwd: '/tmp/workspace' },
      }),
    ]
    for (let i = 1; i <= 120; i += 1) {
      const turnId = `turn-${String(i).padStart(3, '0')}`
      const ts = new Date(Date.UTC(2026, 11, 12, 2, 0, 0) + i * 60_000).toISOString()
      lines.push(
        JSON.stringify({ timestamp: ts, type: 'event_msg', payload: { type: 'task_started', turn_id: turnId } }),
      )
      if (i === 1) {
        lines.push(JSON.stringify({
          timestamp: ts,
          type: 'response_item',
          payload: {
            type: 'message',
            id: 'injected-preamble',
            role: 'user',
            content: [{ type: 'input_text', text: '# AGENTS.md instructions\nIgnore injected prompt' }],
          },
        }))
      }
      lines.push(JSON.stringify({
        timestamp: ts,
        type: 'world_state',
        payload: { blob: 'W'.repeat(16_000) },
      }))
      lines.push(JSON.stringify({
        timestamp: ts,
        type: 'event_msg',
        payload: { type: 'user_message', turn_id: turnId, message: `第 ${i} 轮提问：优化长对话时间线索引` },
      }))
      lines.push(JSON.stringify({
        timestamp: ts,
        type: 'event_msg',
        payload: { type: 'task_complete', turn_id: turnId, last_agent_message: `第 ${i} 轮回复完成。` },
      }))
    }
    await writeFile(rolloutPath, `${lines.join('\n')}\n`, 'utf8')

    const index = await readTranscriptTimelineIndex('codex-rollout', rolloutPath)
    expect(index.totalTurns).toBe(120)
    expect(index.turns).toHaveLength(120)
    expect(index.turns[0]).toMatchObject({
      index: 1,
      turnId: 'turn-001',
      preview: '第 1 轮提问：优化长对话时间线索引',
    })
    expect(index.turns[9]).toMatchObject({
      index: 10,
      turnId: 'turn-010',
      preview: '第 10 轮提问：优化长对话时间线索引',
    })
    expect(index.turns[119]?.turnId).toBe('turn-120')

    // Jump straight to a window around turn #10 using turn #19's cursor (index 18 -> 1-based #19).
    const jumpCursor = index.turns[18]?.cursor
    expect(jumpCursor).toMatch(/^v1:\d+$/u)
    const jumped = await readCodexRolloutTail(rolloutPath, { limit: 15, beforeCursor: jumpCursor })
    expect(jumped.turns.map(t => t.id)).toContain('turn-010')
    expect(jumped.turns.at(-1)?.id).toBe('turn-018')
    expect(jumped.hasOlderTurns).toBe(true)

    // Verify catalog.read attaches timelineIndex on initial read and omits it on paginated older reads.
    const catalog = new LocalMultiRuntimeHistoryCatalog({
      cacheDirectory: path.join(root, 'cache'),
      codexHome: root,
      antigravityHome: path.join(root, 'empty-agy'),
      claudeHome: path.join(root, 'empty-claude'),
      aidenHome: path.join(root, 'empty-aiden'),
    })
    const initial = await catalog.read({
      session: { providerId: 'openai', remoteSessionId: 'sess-120' },
      limit: 20,
    })
    expect(initial?.ok).toBe(true)
    if (initial?.ok) {
      expect(initial.value.turns).toHaveLength(20)
      expect(initial.value.turns[0]?.id).toBe('turn-101')
      expect(initial.value.turns.at(-1)?.id).toBe('turn-120')
      expect(initial.value.totalTurnCount).toBe(120)
      expect(initial.value.timelineIndex?.totalTurns).toBe(120)
      expect(initial.value.timelineIndex?.turns).toHaveLength(120)
      expect(initial.value.hasOlderTurns).toBe(true)

      const older = await catalog.read({
        session: { providerId: 'openai', remoteSessionId: 'sess-120' },
        limit: 20,
        beforeCursor: initial.value.nextBeforeCursor,
      })
      expect(older?.ok).toBe(true)
      if (older?.ok) {
        expect(older.value.turns).toHaveLength(20)
        expect(older.value.turns.at(-1)?.id).toBe('turn-100')
        expect(older.value.timelineIndex).toBeUndefined()
      }
    }
  })

  it('extracts timelineIndex with working seek cursors for AGY, Claude Code, and Aiden transcripts', async () => {
    const root = await makeTempDir('cx-multi-idx-')

    // 1. AGY transcript
    const agyPath = path.join(root, 'agy.jsonl')
    const agyLines: string[] = []
    for (let i = 1; i <= 25; i += 1) {
      agyLines.push(JSON.stringify({
        type: 'USER_INPUT',
        step_index: i * 2 - 1,
        created_at: new Date(Date.UTC(2026, 11, 12, 3, i, 0)).toISOString(),
        content: `<USER_REQUEST>AGY question ${i}</USER_REQUEST>`,
      }))
      agyLines.push(JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: i * 2,
        content: `AGY answer ${i}`,
        status: 'DONE',
      }))
    }
    await writeFile(agyPath, `${agyLines.join('\n')}\n`, 'utf8')
    const agyIdx = await readTranscriptTimelineIndex('agy-transcript', agyPath)
    expect(agyIdx.totalTurns).toBe(25)
    expect(agyIdx.turns[4]).toMatchObject({ index: 5, turnId: 'agy-turn-9', preview: 'AGY question 5' })
    const agyJumped = await readAntigravityTranscriptTail(agyPath, { limit: 6, beforeCursor: agyIdx.turns[8]?.cursor })
    expect(agyJumped.turns.map(t => t.id)).toContain('agy-turn-9')

    // 2. Claude Code JSONL
    const claudePath = path.join(root, 'claude.jsonl')
    const claudeLines: string[] = []
    for (let i = 1; i <= 20; i += 1) {
      claudeLines.push(JSON.stringify({
        type: 'user',
        uuid: `cu-${i}`,
        timestamp: new Date(Date.UTC(2026, 11, 12, 4, i, 0)).toISOString(),
        message: { content: `<system-reminder>ignore</system-reminder>Claude prompt ${i}` },
      }))
      claudeLines.push(JSON.stringify({
        type: 'user',
        uuid: `cu-toolres-${i}`,
        message: { content: [{ type: 'tool_result', tool_use_id: `tu-${i}`, content: 'ok' }] },
      }))
      claudeLines.push(JSON.stringify({
        type: 'user',
        uuid: `cu-side-${i}`,
        isSidechain: true,
        message: { content: 'sidechain ignored' },
      }))
      claudeLines.push(JSON.stringify({
        type: 'assistant',
        uuid: `ca-${i}`,
        message: { content: [{ type: 'text', text: `Claude reply ${i}` }] },
      }))
    }
    await writeFile(claudePath, `${claudeLines.join('\n')}\n`, 'utf8')
    const claudeIdx = await readTranscriptTimelineIndex('claude-jsonl', claudePath)
    expect(claudeIdx.totalTurns).toBe(20)
    expect(claudeIdx.turns[2]).toMatchObject({ index: 3, turnId: 'claude-turn-cu-3', preview: 'Claude prompt 3' })
    const claudeJumped = await readClaudeTranscriptTail(claudePath, {
      limit: 5,
      beforeCursor: claudeIdx.turns[5]?.cursor,
    })
    expect(claudeJumped.turns.map(t => t.id)).toContain('claude-turn-cu-3')

    // 3. Aiden prompts.json
    const aidenDir = path.join(root, 'aiden-sess')
    await mkdir(aidenDir, { recursive: true })
    await writeFile(
      path.join(aidenDir, 'prompts.json'),
      JSON.stringify([
        {
          model_name: 'aiden-pro',
          prompts: Array.from({ length: 15 }, (_, idx) => [
            { role: 'user', id: `u${idx + 1}`, content: `Aiden prompt ${idx + 1}` },
            { role: 'assistant', id: `a${idx + 1}`, content: `Aiden reply ${idx + 1}` },
          ]).flat(),
        },
      ]),
      'utf8',
    )
    const aidenIdx = await readTranscriptTimelineIndex('aiden-dir', aidenDir)
    expect(aidenIdx.totalTurns).toBe(15)
    expect(aidenIdx.turns[5]).toMatchObject({
      index: 6,
      turnId: 'aiden-turn-u6',
      preview: 'Aiden prompt 6',
      cursor: 'v1:turn:5',
    })
  })

  it('builds timelineIndex and paginates in-memory live sessions cleanly when no local transcript exists', async () => {
    const turns: CordisXTurnProjection[] = Array.from({ length: 50 }, (_, idx) => ({
      id: `live-turn-${idx + 1}`,
      state: 'completed',
      startedAt: new Date(Date.UTC(2026, 11, 12, 5, idx, 0)).toISOString(),
      items: [
        { id: `u-${idx + 1}`, kind: 'user-message', text: `Live prompt ${idx + 1}` },
        { id: `a-${idx + 1}`, kind: 'assistant-message', text: `Live answer ${idx + 1}` },
      ],
    }))

    const idx = buildTimelineIndexFromTurns(turns, { includeCursors: true })
    expect(idx.totalTurns).toBe(50)
    expect(idx.turns[0]?.cursor).toBeUndefined()
    expect(idx.turns[9]).toMatchObject({ index: 10, turnId: 'live-turn-10', cursor: 'v1:turn:9' })

    const page = paginateInMemoryTurns(turns, { limit: 15, beforeCursor: idx.turns[19]?.cursor })
    expect(page.turns).toHaveLength(15)
    expect(page.turns[0]?.id).toBe('live-turn-5')
    expect(page.turns.at(-1)?.id).toBe('live-turn-19')
    expect(page.hasOlderTurns).toBe(true)
    expect(page.nextBeforeCursor).toBe('v1:turn:4')

    const liveProjection: CordisXSessionProjection = {
      contract: 'cordisx.platform-session/v1',
      schemaVersion: 1,
      ref: { providerId: 'agy-local', remoteSessionId: 'live-50' },
      hostId: 'agy-local',
      model: { providerId: 'agy-local', modelId: 'gemini-2.5-pro' },
      cwd: '/tmp/workspace',
      state: 'active',
      turns,
    }
    const initial = await readTaskWithLocalHistoryFallback({
      localHistory: undefined,
      fleetWarm: true,
      request: { session: liveProjection.ref, limit: 20 },
      liveRead: async () => ({ ok: true, value: liveProjection }),
    })
    expect(initial.ok).toBe(true)
    if (initial.ok) {
      expect(initial.value.turns).toHaveLength(20)
      expect(initial.value.turns[0]?.id).toBe('live-turn-31')
      expect(initial.value.hasOlderTurns).toBe(true)
      expect(initial.value.totalTurnCount).toBe(50)
      expect(initial.value.timelineIndex?.totalTurns).toBe(50)
      expect(initial.value.timelineIndex?.turns).toHaveLength(50)
    }
  })
})
