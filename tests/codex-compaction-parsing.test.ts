import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CodexAgentHistoryHost } from '../packages/cli/src/launcher/agent-history.js'
import {
  clearTimelineIndexCacheForTests,
  LocalMultiRuntimeHistoryCatalog,
  readCodexRolloutTail,
  readTranscriptTimelineIndex,
} from '../packages/cli/src/local-history/index.js'
import { projectItem, projectTurns } from '../packages/cli/src/providers/local-turn-projection.js'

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

describe('Codex compaction parsing across rollout tail, timeline index, live projection, and agent history', () => {
  it('parses paired top-level type=compacted and item_completed ContextCompaction without dropping or duplicating, and preserves timing & post-compaction token delta', async () => {
    const root = await makeTempDir('cx-codex-compact-paired-')
    const sessionId = '01a27e3d-b149-7541-a0b1-900ae81ebd30'
    const rolloutPath = path.join(root, `sessions/2026/12/16/rollout-2026-12-16T17-45-02-${sessionId}.jsonl`)
    await mkdir(path.dirname(rolloutPath), { recursive: true })

    // Simulate >256KB replacement_history embedding both `additional_tools` and `function_call_output`.
    const replacementHistory = [
      {
        type: 'additional_tools',
        id: 'at_1',
        role: 'developer',
        tools: [{ type: 'custom', name: 'exec', description: 'X'.repeat(16 * 1024) }],
      },
      {
        type: 'function_call_output',
        call_id: 'call_prior',
        output: 'Y'.repeat(260 * 1024),
      },
    ]

    const lines = [
      JSON.stringify({
        timestamp: '2026-12-19T17:36:00.000Z',
        type: 'session_meta',
        payload: { id: sessionId, cwd: '/tmp/workspace' },
      }),
      // Turn 1: pre-compaction turn
      JSON.stringify({
        timestamp: '2026-12-19T17:36:10.000Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'turn-pre' },
      }),
      JSON.stringify({
        timestamp: '2026-12-19T17:36:11.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', turn_id: 'turn-pre', message: 'Before compaction' },
      }),
      JSON.stringify({
        timestamp: '2026-12-19T17:36:51.853Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 232_175_572,
              cached_input_tokens: 230_453_711,
              cache_write_input_tokens: 0,
              output_tokens: 310_878,
              reasoning_output_tokens: 12_410,
              total_tokens: 232_486_450,
            },
            last_token_usage: {
              input_tokens: 244_896,
              cached_input_tokens: 244_671,
              cache_write_input_tokens: 0,
              output_tokens: 93,
              reasoning_output_tokens: 0,
              total_tokens: 244_989,
            },
            model_context_window: 258_400,
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-19T17:36:52.345Z',
        type: 'event_msg',
        payload: { type: 'task_complete', turn_id: 'turn-pre', last_agent_message: 'Pre-compaction reply.' },
      }),
      // Turn 2: compacted turn matching real Codex rollout schema
      JSON.stringify({
        timestamp: '2026-12-19T17:40:00.509Z',
        type: 'event_msg',
        payload: {
          type: 'task_started',
          turn_id: '01a28f63-9de9-7943-ba5b-0b858ba48cab',
          turn_attribution: { turn_id: '01a28f63-9de9-7943-ba5b-0b858ba48cab' },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-19T17:40:44.819Z',
        ordinal: 12214,
        type: 'compacted',
        payload: {
          message: '',
          replacement_history: replacementHistory,
          window_number: 6,
          window_id: '01a28f64-4c83-7c12-b927-d0e2e29815bb',
          compaction_response_id: 'resp_compact_6',
          latest_token_usage_record: {
            turn_id: '01a28f63-9de9-7943-ba5b-0b858ba48cab',
            model: 'gpt-6.3-astra',
            usage: {
              input_tokens: 245_009,
              cached_input_tokens: 244_893,
              output_tokens: 1_993,
              total_tokens: 247_002,
            },
          },
          resume_metadata: {
            last_started_turn_id: '01a28f63-9de9-7943-ba5b-0b858ba48cab',
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-19T17:40:44.971Z',
        ordinal: 12218,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 232_175_572,
              cached_input_tokens: 230_453_711,
              cache_write_input_tokens: 0,
              output_tokens: 310_878,
              reasoning_output_tokens: 12_410,
              total_tokens: 232_486_450,
            },
            last_token_usage: {
              input_tokens: 0,
              cached_input_tokens: 0,
              cache_write_input_tokens: 0,
              output_tokens: 0,
              reasoning_output_tokens: 0,
              total_tokens: 57_183,
            },
            model_context_window: 258_400,
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-19T17:40:45.104Z',
        ordinal: 12219,
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          thread_id: sessionId,
          turn_id: '01a28f63-9de9-7943-ba5b-0b858ba48cab',
          item: { type: 'ContextCompaction', id: '01a28f63-a11f-75b0-966b-8f656ed4fed5' },
          started_at_ms: 1797702000927,
          completed_at_ms: 1797702045104,
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-19T17:40:51.909Z',
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: '01a28f63-9de9-7943-ba5b-0b858ba48cab',
          item: {
            type: 'AgentMessage',
            id: 'msg_post_compact',
            content: [{ type: 'Text', text: 'Post-compaction reply.' }],
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-19T17:40:52.528Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 232_231_199,
              cached_input_tokens: 230_463_567,
              cache_write_input_tokens: 0,
              output_tokens: 310_946,
              reasoning_output_tokens: 12_410,
              total_tokens: 232_542_145,
            },
            last_token_usage: {
              input_tokens: 55_627,
              cached_input_tokens: 9_856,
              cache_write_input_tokens: 0,
              output_tokens: 68,
              reasoning_output_tokens: 0,
              total_tokens: 55_695,
            },
            model_context_window: 258_400,
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-19T17:40:54.506Z',
        type: 'event_msg',
        payload: {
          type: 'task_complete',
          turn_id: '01a28f63-9de9-7943-ba5b-0b858ba48cab',
          last_agent_message: 'Post-compaction reply.',
        },
      }),
    ]

    await writeFile(rolloutPath, `${lines.join('\n')}\n`, 'utf8')

    // Full tail read
    const fullTail = await readCodexRolloutTail(rolloutPath, { limit: 10 })
    expect(fullTail.detectedModelId).toBe('gpt-6.3-astra')
    expect(fullTail.turns).toHaveLength(2)

    const compactedTurn = fullTail.turns[1]!
    expect(compactedTurn.id).toBe('01a28f63-9de9-7943-ba5b-0b858ba48cab')
    const compactions = compactedTurn.items.filter(item => item.activity?.kind === 'compaction')
    expect(compactions).toHaveLength(1)
    expect(compactions[0]).toEqual({
      id: '01a28f63-a11f-75b0-966b-8f656ed4fed5',
      kind: 'unknown',
      activity: {
        contract: 'cordisx.platform-history-activity/v1',
        schemaVersion: 1,
        kind: 'compaction',
        state: 'completed',
      },
      startedAt: new Date(1797702000927).toISOString(),
      completedAt: new Date(1797702045104).toISOString(),
      durationMs: 44_177,
    })
    expect(compactedTurn.usage).toEqual({
      inputTokens: 55_627,
      outputTokens: 68,
      cachedInputTokens: 9_856,
      cacheCreationTokens: 0,
      reasoningTokens: 0,
      totalTokens: 55_695,
      contextWindow: 258_400,
    })

    // Tail read starting directly on the compacted turn (limit: 1 -> baseline token_count is first seen)
    const singleTail = await readCodexRolloutTail(rolloutPath, { limit: 1 })
    expect(singleTail.turns).toHaveLength(1)
    expect(singleTail.turns[0]!.usage).toEqual({
      inputTokens: 55_627,
      outputTokens: 68,
      cachedInputTokens: 9_856,
      cacheCreationTokens: 0,
      reasoningTokens: 0,
      totalTokens: 55_695,
      contextWindow: 258_400,
    })

    // Catalog read (routes through readCodexRolloutTail + readTranscriptTimelineIndex)
    const catalog = new LocalMultiRuntimeHistoryCatalog({
      cacheDirectory: path.join(root, 'cache'),
      codexHome: root,
      antigravityHome: path.join(root, 'empty-agy'),
      claudeHome: path.join(root, 'empty-claude'),
      aidenHome: path.join(root, 'empty-aiden'),
    })
    const catalogRead = await catalog.read({ session: { providerId: 'openai', remoteSessionId: sessionId }, limit: 10 })
    expect(catalogRead?.ok).toBe(true)
    if (catalogRead?.ok) {
      expect(catalogRead.value.turns[1]!.items.filter(i => i.activity?.kind === 'compaction')).toHaveLength(1)
      expect(catalogRead.value.timelineIndex?.totalTurns).toBe(2)
    }
  })

  it('parses standalone top-level type=compacted with summary and fallback token baseline, plus item_started/item_completed and multiple compactions', async () => {
    const dir = await makeTempDir('cx-codex-compact-variants-')
    const rolloutPath = path.join(dir, 'rollout-variants.jsonl')
    const lines = [
      // Turn 1: standalone type=compacted with summary + fallback usage and no item_completed ContextCompaction
      JSON.stringify({
        timestamp: '2026-12-14T04:51:26.737Z',
        ordinal: 2,
        type: 'compacted',
        payload: {
          message: 'Summary from prior model window.',
          replacement_history: [{
            type: 'additional_tools',
            tools: [{ name: 'exec', description: 'Z'.repeat(12_000) }],
          }],
          window_id: 'win-solo-1',
          latest_token_usage_record: {
            turn_id: 'turn-solo-compacted',
            model: 'gpt-6.1-terra',
            usage: { input_tokens: 180_000, cached_input_tokens: 170_000, output_tokens: 2_400, total_tokens: 182_400 },
          },
          resume_metadata: { last_started_turn_id: 'turn-solo-compacted' },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-14T04:51:27.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          turn_id: 'turn-solo-compacted',
          info: {
            total_token_usage: { input_tokens: 180_000, output_tokens: 2_400, total_tokens: 182_400 },
            last_token_usage: { input_tokens: 0, output_tokens: 0, total_tokens: 42_500 },
            model_context_window: 258_400,
          },
        },
      }),
      // Turn 2: standalone ContextCompaction items separated by a tool call, plus active item_started compaction
      JSON.stringify({
        timestamp: '2026-12-14T05:00:00.000Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'turn-multi-compact' },
      }),
      JSON.stringify({
        timestamp: '2026-12-14T05:00:01.000Z',
        type: 'event_msg',
        payload: {
          type: 'item_started',
          turn_id: 'turn-multi-compact',
          item: { type: 'ContextCompaction', id: 'cmp-1' },
          started_at_ms: 1765688401000,
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-14T05:00:06.000Z',
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: 'turn-multi-compact',
          item: { type: 'ContextCompaction', id: 'cmp-1' },
          started_at_ms: 1765688401000,
          completed_at_ms: 1765688406000,
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-14T05:00:07.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          id: 'fc-between',
          call_id: 'call-between',
          name: 'read_file',
          internal_chat_message_metadata_passthrough: { turn_id: 'turn-multi-compact' },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-14T05:00:08.000Z',
        type: 'event_msg',
        payload: {
          type: 'item_started',
          turn_id: 'turn-multi-compact',
          item: { type: 'ContextCompaction', id: 'cmp-2' },
          started_at_ms: 1765688408000,
        },
      }),
    ]
    await writeFile(rolloutPath, `${lines.join('\n')}\n`, 'utf8')

    const res = await readCodexRolloutTail(rolloutPath, { limit: 10 })
    expect(res.detectedModelId).toBe('gpt-6.1-terra')
    expect(res.turns).toHaveLength(2)

    const soloTurn = res.turns[0]!
    expect(soloTurn.id).toBe('turn-solo-compacted')
    expect(soloTurn.items).toEqual([
      {
        id: 'win-solo-1',
        kind: 'unknown',
        text: 'Summary from prior model window.',
        activity: {
          contract: 'cordisx.platform-history-activity/v1',
          schemaVersion: 1,
          kind: 'compaction',
          state: 'completed',
        },
        startedAt: '2026-12-14T04:51:26.737Z',
      },
    ])
    expect(soloTurn.usage).toEqual({
      totalTokens: 42_500,
      contextWindow: 258_400,
    })

    const multiTurn = res.turns[1]!
    const multiCompactions = multiTurn.items.filter(item => item.activity?.kind === 'compaction')
    expect(multiCompactions).toHaveLength(2)
    expect(multiCompactions[0]).toMatchObject({
      id: 'cmp-1',
      durationMs: 5_000,
      activity: { kind: 'compaction', state: 'completed' },
    })
    expect(multiCompactions[1]).toMatchObject({
      id: 'cmp-2',
      activity: { kind: 'compaction', state: 'in-progress' },
    })

    const index = await readTranscriptTimelineIndex('codex-rollout', rolloutPath)
    expect(index.totalTurns).toBe(2)
    expect(index.turns[0]?.preview).toBe('Summary from prior model window.')
  })

  it('projects both contextCompaction and ContextCompaction in live local-turn-projection and agent-history', async () => {
    const projectedUpper = projectItem(
      {
        id: 'cc-upper',
        type: 'ContextCompaction',
        status: 'completed',
        summary: 'Live compaction summary',
        started_at_ms: 1797702000000,
        completed_at_ms: 1797702004500,
      },
      0,
    )
    expect(projectedUpper).toEqual({
      id: 'cc-upper',
      kind: 'unknown',
      text: 'Live compaction summary',
      activity: {
        contract: 'cordisx.platform-history-activity/v1',
        schemaVersion: 1,
        kind: 'compaction',
        state: 'completed',
      },
      startedAt: new Date(1797702000000).toISOString(),
      completedAt: new Date(1797702004500).toISOString(),
      durationMs: 4_500,
    })
    const [turn] = projectTurns([
      { id: 'live-t1', status: 'completed', items: [{ id: 'cc-lower', type: 'contextCompaction' }] },
    ])
    expect(turn?.items[0]?.activity).toEqual({
      contract: 'cordisx.platform-history-activity/v1',
      schemaVersion: 1,
      kind: 'compaction',
      state: 'unknown',
    })

    // Agent history: ContextCompaction item_completed without top-level `compacted` must still set coverage.compacted = true
    const root = await makeTempDir('cx-agent-hist-compact-')
    const codexHome = path.join(root, 'codex-home')
    const cacheDir = path.join(root, 'cache')
    const sessionId = 'session-item-compact'
    await mkdir(path.join(codexHome, 'sessions/2026/12/19'), { recursive: true })
    await writeFile(
      path.join(codexHome, `sessions/2026/12/19/rollout-2026-12-19T00-00-00-${sessionId}.jsonl`),
      [
        JSON.stringify({
          ordinal: 0,
          timestamp: '2026-12-19T00:00:00.000Z',
          type: 'session_meta',
          payload: { id: sessionId },
        }),
        JSON.stringify({
          ordinal: 1,
          timestamp: '2026-12-19T00:00:01.000Z',
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            turn_id: 'turn-only-item-compact',
            item: { type: 'ContextCompaction', id: 'ctx-cmp-item-1' },
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    )

    const host = new CodexAgentHistoryHost({
      codexHome,
      cacheDir,
      profileName: 'codex:default',
      secret: Buffer.alloc(32, 3),
    })
    try {
      const page = await host.query(
        { sessionId, limit: 100, payloadPolicy: 'referenced' },
        { ownerKey: 'file:///plugins/trace.ts', generation: 'g1' },
      )
      expect(page.ok).toBe(true)
      if (page.ok) {
        expect(page.value.coverage.compacted).toBe(true)
        const compactEvent = page.value.events.find(e => e.type === 'item.lifecycle' && e.itemId === 'ctx-cmp-item-1')
        expect(compactEvent).toMatchObject({
          turnId: 'turn-only-item-compact',
          itemId: 'ctx-cmp-item-1',
          data: { phase: 'completed', kind: 'compaction', status: 'completed' },
        })
      }
    } finally {
      host.dispose()
    }
  })
})
