import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  readAidenSessionTail,
  readAntigravityTranscriptTail,
  readClaudeTranscriptTail,
  readCodexRolloutTail,
} from '../packages/cli/src/local-history/transcript-parsers.js'
import { projectItem, projectTurns } from '../packages/cli/src/providers/local-turn-projection.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('Trace telemetry extraction (real tokens & per-tool/per-turn timing)', () => {
  it('extracts exact Codex token_count deltas without double-counting and matches small & large tool call durations', async () => {
    const dir = await makeTempDir('cx-codex-telemetry-')
    const rolloutPath = path.join(dir, 'rollout-codex.jsonl')
    const hugeOutput = 'X'.repeat(24 * 1024)

    const lines = [
      // Turn 1: two LLM calls + one duplicate token_count snapshot + one null info + small & huge tool calls
      JSON.stringify({
        timestamp: '2026-12-03T08:14:00.000Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'turn-1' },
      }),
      JSON.stringify({
        timestamp: '2026-12-03T08:14:00.100Z',
        type: 'event_msg',
        payload: { type: 'user_message', turn_id: 'turn-1', message: 'Run diagnostics' },
      }),
      JSON.stringify({
        timestamp: '2026-12-03T08:14:01.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          id: 'fc-1',
          call_id: 'call_small_1',
          name: 'read_file',
          status: 'in_progress',
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-03T08:14:02.250Z',
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          id: 'fco-1',
          call_id: 'call_small_1',
          output: 'ok',
        },
      }),
      // First token_count: cumulative starts at 1_000_000_000 (simulating tail-read of a huge session)
      JSON.stringify({
        timestamp: '2026-12-03T08:14:02.300Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 1_000_020_000,
              cached_input_tokens: 999_015_000,
              cache_write_input_tokens: 500_000,
              output_tokens: 100_120,
              reasoning_output_tokens: 50_040,
              total_tokens: 1_000_120_120,
            },
            last_token_usage: {
              input_tokens: 20_000,
              cached_input_tokens: 15_000,
              cache_write_input_tokens: 4_000,
              output_tokens: 120,
              reasoning_output_tokens: 40,
              total_tokens: 20_120,
            },
            model_context_window: 475_000,
          },
        },
      }),
      // Duplicate token_count snapshot (identical total_token_usage -> MUST be ignored!)
      JSON.stringify({
        timestamp: '2026-12-03T08:14:02.305Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 1_000_020_000,
              cached_input_tokens: 999_015_000,
              cache_write_input_tokens: 500_000,
              output_tokens: 100_120,
              reasoning_output_tokens: 50_040,
              total_tokens: 1_000_120_120,
            },
            last_token_usage: {
              input_tokens: 20_000,
              cached_input_tokens: 15_000,
              cache_write_input_tokens: 4_000,
              output_tokens: 120,
              reasoning_output_tokens: 40,
              total_tokens: 20_120,
            },
            model_context_window: 475_000,
          },
        },
      }),
      // Null info snapshot -> safely ignored
      JSON.stringify({
        timestamp: '2026-12-03T08:14:02.310Z',
        type: 'event_msg',
        payload: { type: 'token_count', info: null },
      }),
      // Large custom_tool_call (> 8KB output, skipped by fast raw-line skipper)
      JSON.stringify({
        timestamp: '2026-12-03T08:14:03.000Z',
        type: 'response_item',
        payload: {
          type: 'custom_tool_call',
          id: 'ctc-1',
          call_id: 'call_huge_2',
          name: 'exec_command',
          status: 'completed',
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-03T08:14:06.750Z',
        type: 'response_item',
        payload: {
          type: 'custom_tool_call_output',
          id: 'ctco-1',
          call_id: 'call_huge_2',
          output: hugeOutput,
        },
      }),
      // Second LLM call delta in Turn 1 (+22_000 input, +19_000 cached, +1_000 cache_write, +280 output, +160 reasoning)
      JSON.stringify({
        timestamp: '2026-12-03T08:14:07.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 1_000_042_000,
              cached_input_tokens: 999_034_000,
              cache_write_input_tokens: 501_000,
              output_tokens: 100_400,
              reasoning_output_tokens: 50_200,
              total_tokens: 1_000_142_400,
            },
            last_token_usage: {
              input_tokens: 22_000,
              cached_input_tokens: 19_000,
              cache_write_input_tokens: 1_000,
              output_tokens: 280,
              reasoning_output_tokens: 160,
              total_tokens: 22_280,
            },
            model_context_window: 475_000,
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-03T08:14:08.500Z',
        type: 'event_msg',
        payload: { type: 'task_complete', turn_id: 'turn-1', last_agent_message: 'Diagnostics complete.' },
      }),
      // Turn 2: verifies delta carries cleanly across turns and clock skew clamps to 0ms
      JSON.stringify({
        timestamp: '2026-12-03T08:15:00.000Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'turn-2' },
      }),
      JSON.stringify({
        timestamp: '2026-12-03T08:15:00.200Z',
        type: 'event_msg',
        payload: { type: 'user_message', turn_id: 'turn-2', message: 'Quick follow-up' },
      }),
      JSON.stringify({
        timestamp: '2026-12-03T08:15:02.000Z',
        type: 'response_item',
        payload: { type: 'function_call', id: 'fc-skew', call_id: 'call_skew', name: 'stat' },
      }),
      JSON.stringify({
        timestamp: '2026-12-03T08:15:01.900Z',
        type: 'response_item',
        payload: { type: 'function_call_output', id: 'fco-skew', call_id: 'call_skew', output: 'ok' },
      }),
      JSON.stringify({
        timestamp: '2026-12-03T08:15:03.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 1_000_052_000,
              cached_input_tokens: 999_043_000,
              cache_write_input_tokens: 501_500,
              output_tokens: 100_500,
              reasoning_output_tokens: 50_220,
              total_tokens: 1_000_152_500,
            },
            last_token_usage: {
              input_tokens: 10_000,
              cached_input_tokens: 9_000,
              cache_write_input_tokens: 500,
              output_tokens: 100,
              reasoning_output_tokens: 20,
              total_tokens: 10_100,
            },
            model_context_window: 475_000,
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-03T08:15:05.000Z',
        type: 'event_msg',
        payload: { type: 'task_complete', turn_id: 'turn-2', last_agent_message: 'All clear.' },
      }),
    ]

    await writeFile(rolloutPath, `${lines.join('\n')}\n`, 'utf8')
    const result = await readCodexRolloutTail(rolloutPath, { limit: 10 })

    expect(result.turns).toHaveLength(2)

    const t1 = result.turns[0]!
    expect(t1.startedAt).toBe('2026-12-03T08:14:00.000Z')
    expect(t1.completedAt).toBe('2026-12-03T08:14:08.500Z')
    expect(t1.durationMs).toBe(8500)
    expect(t1.usage).toEqual({
      inputTokens: 42_000,
      outputTokens: 400,
      cachedInputTokens: 34_000,
      cacheCreationTokens: 5_000,
      reasoningTokens: 200,
      totalTokens: 42_400,
      contextWindow: 475_000,
    })

    const smallTool = t1.items.find(i => i.id === 'fc-1')
    expect(smallTool?.startedAt).toBe('2026-12-03T08:14:01.000Z')
    expect(smallTool?.completedAt).toBe('2026-12-03T08:14:02.250Z')
    expect(smallTool?.durationMs).toBe(1250)
    expect(smallTool?.activity?.state).toBe('completed')

    const hugeTool = t1.items.find(i => i.id === 'ctc-1')
    expect(hugeTool?.startedAt).toBe('2026-12-03T08:14:03.000Z')
    expect(hugeTool?.completedAt).toBe('2026-12-03T08:14:06.750Z')
    expect(hugeTool?.durationMs).toBe(3750)

    const t2 = result.turns[1]!
    expect(t2.startedAt).toBe('2026-12-03T08:15:00.000Z')
    expect(t2.completedAt).toBe('2026-12-03T08:15:05.000Z')
    expect(t2.durationMs).toBe(5000)
    expect(t2.usage).toEqual({
      inputTokens: 10_000,
      outputTokens: 100,
      cachedInputTokens: 9_000,
      cacheCreationTokens: 500,
      reasoningTokens: 20,
      totalTokens: 10_100,
      contextWindow: 475_000,
    })

    const skewTool = t2.items.find(i => i.id === 'fc-skew')
    expect(skewTool?.durationMs).toBe(0)
  })

  it('extracts Claude Code message.usage deduplicated by message.id and tool_use -> tool_result timings', async () => {
    const dir = await makeTempDir('cx-claude-telemetry-')
    const jsonlPath = path.join(dir, 'session.jsonl')

    const lines = [
      JSON.stringify({
        type: 'user',
        uuid: 'u-1',
        timestamp: '2026-10-29T17:02:00.000Z',
        message: { role: 'user', content: 'Inspect build errors' },
      }),
      // Two assistant lines sharing the SAME message.id (`msg_1`) -> usage must NOT double-count!
      JSON.stringify({
        type: 'assistant',
        uuid: 'a-1a',
        timestamp: '2026-10-29T17:02:01.000Z',
        message: {
          id: 'msg_1',
          model: 'claude-sonnet-4-5',
          usage: {
            input_tokens: 100,
            cache_read_input_tokens: 8_000,
            cache_creation_input_tokens: 1_900,
            output_tokens: 120,
            output_tokens_details: { thinking_tokens: 50 },
          },
          content: [{ type: 'thinking', thinking: 'Checking build logs first.' }],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a-1b',
        timestamp: '2026-10-29T17:02:01.400Z',
        message: {
          id: 'msg_1',
          model: 'claude-sonnet-4-5',
          usage: {
            input_tokens: 100,
            cache_read_input_tokens: 8_000,
            cache_creation_input_tokens: 1_900,
            output_tokens: 150,
            output_tokens_details: { thinking_tokens: 50 },
          },
          content: [{ type: 'tool_use', id: 'toolu_bash_1', name: 'Bash', input: { command: 'npm test' } }],
        },
      }),
      // Tool result with error flag
      JSON.stringify({
        type: 'user',
        uuid: 'u-tool-res-1',
        timestamp: '2026-10-29T17:02:06.200Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_bash_1', is_error: true, content: 'exit 1' }],
        },
      }),
      // Second distinct message.id (`msg_2`) in the same turn
      JSON.stringify({
        type: 'assistant',
        uuid: 'a-2',
        timestamp: '2026-10-29T17:02:10.000Z',
        message: {
          id: 'msg_2',
          model: 'claude-sonnet-4-5',
          usage: {
            input_tokens: 50,
            cache_read_input_tokens: 9_950,
            cache_creation_input_tokens: 0,
            output_tokens: 250,
            output_tokens_details: { thinking_tokens: 30 },
          },
          content: [{ type: 'text', text: 'Found a failing test.' }],
        },
      }),
    ]

    await writeFile(jsonlPath, `${lines.join('\n')}\n`, 'utf8')
    const result = await readClaudeTranscriptTail(jsonlPath, { limit: 10 })

    expect(result.turns).toHaveLength(1)
    const turn = result.turns[0]!
    expect(turn.startedAt).toBe('2026-10-29T17:02:00.000Z')
    expect(turn.completedAt).toBe('2026-10-29T17:02:10.000Z')
    expect(turn.durationMs).toBe(10_000)
    // msg_1 input = 100 + 8000 + 1900 = 10000, msg_2 input = 50 + 9950 + 0 = 10000 -> total 20000
    // msg_1 output = max(120, 150) = 150, msg_2 output = 250 -> total 400
    expect(turn.usage).toEqual({
      inputTokens: 20_000,
      outputTokens: 400,
      cachedInputTokens: 17_950,
      cacheCreationTokens: 1_900,
      reasoningTokens: 80,
      totalTokens: 20_400,
    })

    const tool = turn.items.find(i => i.id === 'toolu_bash_1')
    expect(tool?.startedAt).toBe('2026-10-29T17:02:01.400Z')
    expect(tool?.completedAt).toBe('2026-10-29T17:02:06.200Z')
    expect(tool?.durationMs).toBe(4800)
    expect(tool?.activity?.state).toBe('failed')
  })

  it('extracts Antigravity and Aiden transcript token usage and timestamps', async () => {
    const dir = await makeTempDir('cx-agy-aiden-telemetry-')

    // Antigravity transcript
    const agyPath = path.join(dir, 'agy.jsonl')
    await writeFile(
      agyPath,
      [
        JSON.stringify({
          step_index: 1,
          type: 'USER_INPUT',
          created_at: '2026-12-08T15:35:30.000Z',
          content: '<USER_REQUEST>Analyze trace metrics</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-08T15:35:36.000Z',
          model: 'gemini-4-neon-high',
          input_tokens: 4_000,
          cache_read_tokens: 16_000,
          output_tokens: 300,
          tool_calls: [
            {
              name: 'read_file',
              started_at: '2026-12-08T15:35:36.100Z',
              completed_at: '2026-12-08T15:35:36.600Z',
            },
          ],
        }),
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-08T15:35:45.000Z',
          input_tokens: 1_000,
          cache_read_tokens: 20_000,
          output_tokens: 200,
          content: 'Analysis complete.',
        }),
      ].join('\n') + '\n',
      'utf8',
    )
    const agyRes = await readAntigravityTranscriptTail(agyPath)
    expect(agyRes.turns).toHaveLength(1)
    expect(agyRes.turns[0]!.startedAt).toBe('2026-12-08T15:35:30.000Z')
    expect(agyRes.turns[0]!.completedAt).toBe('2026-12-08T15:35:45.000Z')
    expect(agyRes.turns[0]!.durationMs).toBe(15_000)
    expect(agyRes.turns[0]!.usage).toEqual({
      inputTokens: 41_000,
      outputTokens: 500,
      cachedInputTokens: 36_000,
      totalTokens: 41_500,
    })
    const agyTool = agyRes.turns[0]!.items.find(i => i.kind === 'tool')
    expect(agyTool?.durationMs).toBe(500)

    // Aiden prompts.json
    const aidenDir = path.join(dir, 'aiden-session')
    await mkdir(aidenDir, { recursive: true })
    await writeFile(
      path.join(aidenDir, 'prompts.json'),
      JSON.stringify([
        {
          model_name: 'aiden-pro',
          prompts: [
            {
              id: 'm1',
              role: 'user',
              content: 'Summarize diff',
              created_at: '2026-12-08T16:00:00.000Z',
            },
            {
              id: 'm2',
              role: 'assistant',
              content: 'Diff looks clean.',
              created_at: '2026-12-08T16:00:04.250Z',
              usage: { input_tokens: 2_500, output_tokens: 180, cached_input_tokens: 1_500, total_tokens: 2_680 },
            },
          ],
        },
      ]),
      'utf8',
    )
    const aidenRes = await readAidenSessionTail(aidenDir)
    expect(aidenRes.turns).toHaveLength(1)
    expect(aidenRes.turns[0]!.startedAt).toBe('2026-12-08T16:00:00.000Z')
    expect(aidenRes.turns[0]!.completedAt).toBe('2026-12-08T16:00:04.250Z')
    expect(aidenRes.turns[0]!.durationMs).toBe(4250)
    expect(aidenRes.turns[0]!.usage).toEqual({
      inputTokens: 2_500,
      outputTokens: 180,
      cachedInputTokens: 1_500,
      totalTokens: 2_680,
    })
  })

  it('passes through usage, startedAt, completedAt, and durationMs on live turn projections', () => {
    const projectedItem = projectItem(
      {
        id: 'cmd-1',
        type: 'commandExecution',
        status: 'completed',
        command: 'npm test',
        exitCode: 0,
        startedAt: '2026-12-09T10:00:01.000Z',
        completedAt: '2026-12-09T10:00:03.450Z',
      },
      0,
    )
    expect(projectedItem.startedAt).toBe('2026-12-09T10:00:01.000Z')
    expect(projectedItem.completedAt).toBe('2026-12-09T10:00:03.450Z')
    expect(projectedItem.durationMs).toBe(2450)

    const turns = projectTurns([
      {
        id: 'live-turn-1',
        status: 'completed',
        usage: {
          inputTokens: 18_000,
          outputTokens: 600,
          cachedInputTokens: 14_000,
          reasoningTokens: 200,
          totalTokens: 18_600,
          contextWindow: 200_000,
        },
        items: [
          {
            id: 'u1',
            type: 'userMessage',
            content: [{ type: 'text', text: 'Run checks' }],
            startedAt: '2026-12-09T10:00:00.000Z',
          },
          {
            id: 'cmd-1',
            type: 'commandExecution',
            status: 'completed',
            command: 'npm test',
            exitCode: 0,
            startedAt: '2026-12-09T10:00:01.000Z',
            completedAt: '2026-12-09T10:00:03.450Z',
          },
          {
            id: 'a1',
            type: 'agentMessage',
            text: 'All checks green.',
            completedAt: '2026-12-09T10:00:05.000Z',
          },
        ],
      },
    ])

    expect(turns).toHaveLength(1)
    expect(turns[0]!.startedAt).toBe('2026-12-09T10:00:00.000Z')
    expect(turns[0]!.completedAt).toBe('2026-12-09T10:00:05.000Z')
    expect(turns[0]!.durationMs).toBe(5000)
    expect(turns[0]!.usage).toEqual({
      inputTokens: 18_000,
      outputTokens: 600,
      cachedInputTokens: 14_000,
      reasoningTokens: 200,
      totalTokens: 18_600,
      contextWindow: 200_000,
    })
  })
})
