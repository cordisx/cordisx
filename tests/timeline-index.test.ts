import { appendFile, mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readTaskWithLocalHistoryFallback } from '../packages/cli/src/cli/service-local-history-router.js'
import {
  buildTimelineIndexFromTurns,
  clearTimelineIndexCacheForTests,
  getTimelineIndexCacheStatsForTests,
  LocalMultiRuntimeHistoryCatalog,
  paginateInMemoryTurns,
  readAntigravityTranscriptTail,
  readClaudeTranscriptTail,
  readCodexRolloutTail,
  readTranscriptTimelineIndex,
  resetTimelineIndexCacheStatsForTests,
  sanitizeTimelinePreview,
} from '../packages/cli/src/local-history/index.js'
import { scanJsonLinesForward } from '../packages/cli/src/local-history/jsonl-tail-scanner.js'
import type { CordisXSessionProjection, CordisXTurnProjection } from '../packages/cli/src/platform-contracts.js'

const tempDirs: string[] = []
const ORIGINAL_CORDISX_HOME = process.env.CORDISX_HOME

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  clearTimelineIndexCacheForTests()
  resetTimelineIndexCacheStatsForTests()
  if (ORIGINAL_CORDISX_HOME === undefined) {
    delete process.env.CORDISX_HOME
  } else {
    process.env.CORDISX_HOME = ORIGINAL_CORDISX_HOME
  }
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

  it('extracts activeContextTokens, contextWindow, isCompaction, and compactionCount across multi-compaction Codex rollouts and buildTimelineIndexFromTurns', async () => {
    const root = await makeTempDir('cx-codex-ctx-')
    const rolloutPath = path.join(root, 'rollout-ctx.jsonl')

    const lines = [
      JSON.stringify({
        timestamp: '2026-12-20T01:00:00.000Z',
        type: 'session_meta',
        payload: { session_id: 'sess-ctx', cwd: '/tmp/workspace' },
      }),
      // Turn 1: multiple token_count snapshots -> keeps latest input_tokens + context window; ignores baseline reset 0.
      JSON.stringify({
        timestamp: '2026-12-20T01:00:01.000Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 't1' },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T01:00:02.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', turn_id: 't1', message: 'Turn 1' },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T01:00:03.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { last_token_usage: { input_tokens: 120_000, output_tokens: 400 }, model_context_window: 258_000 },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T01:00:04.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { last_token_usage: { input_tokens: 185_500, output_tokens: 600 }, model_context_window: 258_000 },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T01:00:05.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 0, output_tokens: 0, total_tokens: 186_100 },
            model_context_window: 258_000,
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T01:00:06.000Z',
        type: 'event_msg',
        payload: { type: 'task_complete', turn_id: 't1', last_agent_message: 'Done 1' },
      }),
      // Turn 2: compacted + paired context_compacted (counts as 1), followed by post-compaction token_count.
      JSON.stringify({
        timestamp: '2026-12-20T01:01:01.000Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 't2' },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T01:01:02.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', turn_id: 't2', message: 'Turn 2 compact' },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T01:01:03.000Z',
        type: 'compacted',
        payload: {
          window_id: 'win-1',
          message: 'Summary 1',
          latest_token_usage_record: { turn_id: 't2', usage: { input_tokens: 245_009, total_tokens: 247_002 } },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T01:01:04.000Z',
        type: 'event_msg',
        payload: { type: 'context_compacted', turn_id: 't2', summary: 'Summary 1' },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T01:01:05.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { last_token_usage: { input_tokens: 34_200, output_tokens: 300 }, model_context_window: 258_000 },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T01:01:06.000Z',
        type: 'event_msg',
        payload: { type: 'task_complete', turn_id: 't2', last_agent_message: 'Done 2' },
      }),
      // Turn 3: two distinct compactions in one turn, using latest_token_usage_record input_tokens.
      JSON.stringify({
        timestamp: '2026-12-20T01:02:01.000Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 't3' },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T01:02:02.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', turn_id: 't3', message: 'Turn 3 double compact' },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T01:02:03.000Z',
        type: 'compacted',
        payload: {
          window_id: 'win-2',
          message: 'Summary 2',
          latest_token_usage_record: { turn_id: 't3', usage: { input_tokens: 240_000 } },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T01:02:04.000Z',
        type: 'event_msg',
        payload: { type: 'context_compacted', turn_id: 't3', summary: 'Summary 2' },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T01:02:05.000Z',
        type: 'compacted',
        payload: {
          window_id: 'win-3',
          message: 'Summary 3',
          latest_token_usage_record: { turn_id: 't3', usage: { input_tokens: 232_500 } },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T01:02:06.000Z',
        type: 'event_msg',
        payload: { type: 'task_complete', turn_id: 't3', last_agent_message: 'Done 3' },
      }),
      // Turn 4: item_completed ContextCompaction event.
      JSON.stringify({
        timestamp: '2026-12-20T01:03:01.000Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 't4' },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T01:03:02.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', turn_id: 't4', message: 'Turn 4 item compaction' },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T01:03:03.000Z',
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: 't4',
          item: { type: 'ContextCompaction', id: 'cc-4', summary: 'Item summary' },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T01:03:04.000Z',
        type: 'event_msg',
        payload: { type: 'task_complete', turn_id: 't4', last_agent_message: 'Done 4' },
      }),
    ]
    await writeFile(rolloutPath, `${lines.join('\n')}\n`, 'utf8')

    const idx = await readTranscriptTimelineIndex('codex-rollout', rolloutPath)
    expect(idx.totalTurns).toBe(4)
    expect(idx.turns[0]).toMatchObject({
      index: 1,
      turnId: 't1',
      activeContextTokens: 185_500,
      contextWindow: 258_000,
    })
    expect(idx.turns[0]?.isCompaction).toBeUndefined()
    expect(idx.turns[0]?.compactionCount).toBeUndefined()
    expect(idx.turns[1]).toMatchObject({
      index: 2,
      turnId: 't2',
      activeContextTokens: 34_200,
      contextWindow: 258_000,
      isCompaction: true,
      compactionCount: 1,
    })
    expect(idx.turns[2]).toMatchObject({
      index: 3,
      turnId: 't3',
      activeContextTokens: 232_500,
      isCompaction: true,
      compactionCount: 2,
    })
    expect(idx.turns[3]).toMatchObject({
      index: 4,
      turnId: 't4',
      isCompaction: true,
      compactionCount: 1,
    })

    const projectedTurns: CordisXTurnProjection[] = [
      {
        id: 'p1',
        state: 'completed',
        usage: { inputTokens: 12_345, outputTokens: 200, contextWindow: 200_000 },
        items: [{ id: 'u1', kind: 'user-message', text: 'Hello' }],
      },
      {
        id: 'p2',
        state: 'completed',
        usage: { inputTokens: 67_890, contextWindow: 200_000 },
        items: [
          {
            id: 'c1',
            kind: 'activity',
            activity: {
              contract: 'cordisx.platform-history-activity/v1',
              schemaVersion: 1,
              kind: 'compaction',
              state: 'completed',
            },
          },
          {
            id: 'c2',
            kind: 'activity',
            activity: {
              contract: 'cordisx.platform-history-activity/v1',
              schemaVersion: 1,
              kind: 'compaction',
              state: 'completed',
            },
          },
          { id: 'u2', kind: 'user-message', text: 'After double compaction' },
        ],
      },
    ]
    const memIdx = buildTimelineIndexFromTurns(projectedTurns)
    expect(memIdx.turns[0]).toMatchObject({
      index: 1,
      turnId: 'p1',
      activeContextTokens: 12_345,
      contextWindow: 200_000,
    })
    expect(memIdx.turns[0]?.isCompaction).toBeUndefined()
    expect(memIdx.turns[1]).toMatchObject({
      index: 2,
      turnId: 'p2',
      activeContextTokens: 67_890,
      contextWindow: 200_000,
      isCompaction: true,
      compactionCount: 2,
    })
  })

  it('incrementally scans only newly appended bytes and invalidates cache on truncation or file replacement', async () => {
    const root = await makeTempDir('cx-codex-inc-')
    const rolloutPath = path.join(root, 'rollout-inc.jsonl')

    const initialContent = [
      JSON.stringify({ timestamp: '2026-12-20T02:00:00.000Z', type: 'session_meta', payload: { session_id: 'inc' } }),
      JSON.stringify({
        timestamp: '2026-12-20T02:00:01.000Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 't1' },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T02:00:02.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', turn_id: 't1', message: 'First turn' },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T02:00:03.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { last_token_usage: { input_tokens: 10_000 }, model_context_window: 258_000 },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T02:00:04.000Z',
        type: 'event_msg',
        payload: { type: 'task_complete', turn_id: 't1', last_agent_message: 'Reply 1' },
      }),
    ].join('\n') + '\n'
    await writeFile(rolloutPath, initialContent, 'utf8')
    const initialBytes = Buffer.byteLength(initialContent, 'utf8')

    // Verify scanJsonLinesForward startOffset skips earlier bytes directly.
    const seenOffsets: number[] = []
    const tailScan = await scanJsonLinesForward(rolloutPath, {
      startOffset: initialBytes,
      onRecord: item => {
        seenOffsets.push(item.startOffset)
      },
    })
    expect(tailScan.scannedBytes).toBe(0)
    expect(tailScan.lastNewlineOffset).toBe(initialBytes)
    expect(seenOffsets).toEqual([])

    const idx1 = await readTranscriptTimelineIndex('codex-rollout', rolloutPath)
    expect(idx1.totalTurns).toBe(1)
    const turn1Snapshot = { ...idx1.turns[0]! }
    expect(getTimelineIndexCacheStatsForTests()).toMatchObject({
      fullScans: 1,
      incrementalScans: 0,
      memoryHits: 0,
      lastStartOffset: 0,
      lastBytesScanned: initialBytes,
    })

    // Unchanged read hits memory cache with zero I/O scan.
    const idx1Hit = await readTranscriptTimelineIndex('codex-rollout', rolloutPath)
    expect(idx1Hit).toBe(idx1)
    expect(getTimelineIndexCacheStatsForTests().memoryHits).toBe(1)

    // Append turn 2 -> ONLY newly appended bytes are scanned; turn 1 preserved verbatim.
    const appendedContent = [
      JSON.stringify({
        timestamp: '2026-12-20T02:01:01.000Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 't2' },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T02:01:02.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', turn_id: 't2', message: 'Second turn' },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T02:01:03.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { last_token_usage: { input_tokens: 24_000 }, model_context_window: 258_000 },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T02:01:04.000Z',
        type: 'event_msg',
        payload: { type: 'task_complete', turn_id: 't2', last_agent_message: 'Reply 2' },
      }),
    ].join('\n') + '\n'
    await appendFile(rolloutPath, appendedContent, 'utf8')
    const appendedBytes = Buffer.byteLength(appendedContent, 'utf8')

    const idx2 = await readTranscriptTimelineIndex('codex-rollout', rolloutPath)
    expect(idx2.totalTurns).toBe(2)
    expect(idx2.turns[0]).toEqual(turn1Snapshot)
    expect(idx2.turns[1]).toMatchObject({
      index: 2,
      turnId: 't2',
      preview: 'Second turn',
      activeContextTokens: 24_000,
      contextWindow: 258_000,
    })
    expect(getTimelineIndexCacheStatsForTests()).toMatchObject({
      fullScans: 1,
      incrementalScans: 1,
      lastStartOffset: initialBytes,
      lastBytesScanned: appendedBytes,
    })

    // Append an unterminated trailing turn line (no '\n'), verify it appears without corrupting cached state.
    const partialLine = JSON.stringify({
      timestamp: '2026-12-20T02:02:01.000Z',
      type: 'event_msg',
      payload: { type: 'user_message', turn_id: 't3', message: 'Partial flush turn' },
    })
    await appendFile(rolloutPath, partialLine, 'utf8')
    const idxPartial = await readTranscriptTimelineIndex('codex-rollout', rolloutPath)
    expect(idxPartial.totalTurns).toBe(3)
    expect(idxPartial.turns[2]).toMatchObject({ index: 3, turnId: 't3', preview: 'Partial flush turn' })

    // Finish flushing newline -> no duplicate turn 3.
    await appendFile(rolloutPath, '\n', 'utf8')
    const idxFlushed = await readTranscriptTimelineIndex('codex-rollout', rolloutPath)
    expect(idxFlushed.totalTurns).toBe(3)
    expect(idxFlushed.turns[2]).toMatchObject({ index: 3, turnId: 't3', preview: 'Partial flush turn' })

    // Truncate file -> cache invalidated, full rescan performed.
    const truncatedContent = [
      JSON.stringify({
        timestamp: '2026-12-20T03:00:01.000Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'fresh-1' },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T03:00:02.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', turn_id: 'fresh-1', message: 'Truncated fresh' },
      }),
    ].join('\n') + '\n'
    await writeFile(rolloutPath, truncatedContent, 'utf8')
    const idxTrunc = await readTranscriptTimelineIndex('codex-rollout', rolloutPath)
    expect(idxTrunc.totalTurns).toBe(1)
    expect(idxTrunc.turns[0]).toMatchObject({ index: 1, turnId: 'fresh-1', preview: 'Truncated fresh' })
    expect(getTimelineIndexCacheStatsForTests().fullScans).toBe(2)

    // Replace file atomically (new inode even with larger size) -> cache invalidated, full rescan performed.
    const replacementPath = path.join(root, 'rollout-replacement.jsonl')
    const replacementContent = [
      JSON.stringify({
        timestamp: '2026-12-20T04:00:01.000Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'rep-1' },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T04:00:02.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', turn_id: 'rep-1', message: 'Replaced inode turn 1' },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T04:00:03.000Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'rep-2' },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T04:00:04.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', turn_id: 'rep-2', message: 'Replaced inode turn 2' },
      }),
    ].join('\n') + '\n'
    await writeFile(replacementPath, replacementContent, 'utf8')
    await rename(replacementPath, rolloutPath)
    const idxReplaced = await readTranscriptTimelineIndex('codex-rollout', rolloutPath)
    expect(idxReplaced.totalTurns).toBe(2)
    expect(idxReplaced.turns[0]).toMatchObject({ index: 1, turnId: 'rep-1', preview: 'Replaced inode turn 1' })
    expect(getTimelineIndexCacheStatsForTests().fullScans).toBe(3)
  })

  it('persists compact disk cache under CORDISX_HOME, restores after restart, and incrementally scans appended bytes', async () => {
    const root = await makeTempDir('cx-codex-disk-')
    const cordisxHome = path.join(root, 'cordisx-home')
    process.env.CORDISX_HOME = cordisxHome
    const rolloutPath = path.join(root, 'rollout-disk.jsonl')

    const initialContent = [
      JSON.stringify({
        timestamp: '2026-12-20T05:00:00.000Z',
        type: 'session_meta',
        payload: { session_id: 'disk-1' },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T05:00:01.000Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'd1' },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T05:00:02.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', turn_id: 'd1', message: 'Disk turn 1' },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T05:00:03.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { last_token_usage: { input_tokens: 42_000 }, model_context_window: 258_000 },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T05:00:04.000Z',
        type: 'compacted',
        payload: {
          window_id: 'dw1',
          message: 'Disk summary',
          latest_token_usage_record: { turn_id: 'd1', usage: { input_tokens: 44_000 } },
        },
      }),
    ].join('\n') + '\n'
    await writeFile(rolloutPath, initialContent, 'utf8')
    const initialBytes = Buffer.byteLength(initialContent, 'utf8')

    const first = await readTranscriptTimelineIndex('codex-rollout', rolloutPath)
    expect(first.totalTurns).toBe(1)
    expect(first.turns[0]).toMatchObject({
      index: 1,
      turnId: 'd1',
      activeContextTokens: 44_000,
      isCompaction: true,
      compactionCount: 1,
    })

    const cacheDir = path.join(cordisxHome, 'cache', 'timeline-index')
    const cachedFiles = (await readdir(cacheDir)).filter(f => f.endsWith('.json'))
    expect(cachedFiles).toHaveLength(1)

    // Simulate service restart: clear in-memory cache and reset stats.
    clearTimelineIndexCacheForTests()
    resetTimelineIndexCacheStatsForTests()

    const restored = await readTranscriptTimelineIndex('codex-rollout', rolloutPath)
    expect(restored).toEqual(first)
    expect(getTimelineIndexCacheStatsForTests()).toMatchObject({
      diskHits: 1,
      fullScans: 0,
      incrementalScans: 0,
    })

    // Simulate another restart AFTER a new turn is appended while offline.
    clearTimelineIndexCacheForTests()
    resetTimelineIndexCacheStatsForTests()

    const appendedContent = [
      JSON.stringify({
        timestamp: '2026-12-20T05:01:01.000Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'd2' },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T05:01:02.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', turn_id: 'd2', message: 'Disk turn 2' },
      }),
      JSON.stringify({
        timestamp: '2026-12-20T05:01:03.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { last_token_usage: { input_tokens: 18_500 }, model_context_window: 258_000 },
        },
      }),
    ].join('\n') + '\n'
    await appendFile(rolloutPath, appendedContent, 'utf8')
    const appendedBytes = Buffer.byteLength(appendedContent, 'utf8')

    const afterAppend = await readTranscriptTimelineIndex('codex-rollout', rolloutPath)
    expect(afterAppend.totalTurns).toBe(2)
    expect(afterAppend.turns[0]).toEqual(first.turns[0])
    expect(afterAppend.turns[1]).toMatchObject({
      index: 2,
      turnId: 'd2',
      preview: 'Disk turn 2',
      activeContextTokens: 18_500,
      contextWindow: 258_000,
    })
    expect(getTimelineIndexCacheStatsForTests()).toMatchObject({
      diskHits: 1,
      fullScans: 0,
      incrementalScans: 1,
      lastStartOffset: initialBytes,
      lastBytesScanned: appendedBytes,
    })

    // Best-effort when CORDISX_HOME points to a regular file (unwritable directory): never throws.
    const blockerFile = path.join(root, 'not-a-dir')
    await writeFile(blockerFile, 'block', 'utf8')
    process.env.CORDISX_HOME = blockerFile
    clearTimelineIndexCacheForTests()
    const bestEffort = await readTranscriptTimelineIndex('codex-rollout', rolloutPath)
    expect(bestEffort.totalTurns).toBe(2)
  })
})
