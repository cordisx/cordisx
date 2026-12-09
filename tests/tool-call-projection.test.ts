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
import { projectTurns } from '../packages/cli/src/providers/local-turn-projection.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

describe('Unredacted local tool call projection across runtimes', () => {
  it('preserves full unredacted functions / exec input, JSON cmd/workdir args, and outputs in Codex rollout transcripts', async () => {
    const root = await makeTempDir('cx-codex-tool-args-')
    const rolloutPath = path.join(root, 'rollout.jsonl')
    const execScript = 'const t = ALL_TOOLS.filter(x => /read_thread/.test(x.name));\ntext(t);\n'
    await writeFile(
      rolloutPath,
      [
        JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } }),
        JSON.stringify({
          type: 'event_msg',
          payload: { type: 'user_message', turn_id: 'turn-1', message: 'Check repo and tools' },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'custom_tool_call',
            id: 'ctc-1',
            status: 'completed',
            call_id: 'call-exec-js',
            namespace: 'functions',
            name: 'exec',
            input: execScript,
            internal_chat_message_metadata_passthrough: { turn_id: 'turn-1' },
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'custom_tool_call_output',
            id: 'ctco-1',
            call_id: 'call-exec-js',
            output: [
              { type: 'input_text', text: 'Script completed\nWall time 0.0 seconds\nOutput:\n' },
              { type: 'input_text', text: '[{"name":"mcp__codex_app__read_thread"}]' },
            ],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'function_call',
            id: 'fc-1',
            status: 'completed',
            call_id: 'call-shell-json',
            namespace: 'functions',
            name: 'exec',
            arguments: JSON.stringify({ cmd: 'git status -sb', workdir: '/Users/dev/project' }),
            internal_chat_message_metadata_passthrough: { turn_id: 'turn-1' },
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'function_call_output',
            id: 'fco-1',
            call_id: 'call-shell-json',
            output: '## main\n M packages/cli/src/providers/local-turn-projection.ts',
          },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: { type: 'task_complete', turn_id: 'turn-1', last_agent_message: 'Done checking.' },
        }),
      ].join('\n') + '\n',
    )

    const result = await readCodexRolloutTail(rolloutPath, { limit: 10 })
    expect(result.turns).toHaveLength(1)
    const tools = result.turns[0]!.items.filter(item => item.kind === 'tool')
    expect(tools).toHaveLength(2)

    expect(tools[0]).toMatchObject({
      id: 'ctc-1',
      kind: 'tool',
      activity: { kind: 'tool', state: 'completed', name: 'functions / exec' },
    })
    expect(tools[0]!.text).toContain('const t = ALL_TOOLS.filter(x => /read_thread/.test(x.name));')
    expect(tools[0]!.text).toContain('\n\noutput:\nScript completed')
    expect(tools[0]!.text).toContain('mcp__codex_app__read_thread')
    expect(tools[0]!.text).not.toContain('[redacted]')

    expect(tools[1]).toMatchObject({
      id: 'fc-1',
      kind: 'tool',
      activity: { kind: 'tool', state: 'completed', name: 'functions / exec' },
    })
    expect(tools[1]!.text).toBe(
      '{\n  "cmd": "git status -sb",\n  "workdir": "/Users/dev/project"\n}\n\noutput:\n## main\n M packages/cli/src/providers/local-turn-projection.ts',
    )
  })

  it('preserves full unredacted arguments and tool_result outputs in Claude Code transcripts', async () => {
    const root = await makeTempDir('cx-claude-tool-args-')
    const filePath = path.join(root, 'session.jsonl')
    await writeFile(
      filePath,
      [
        JSON.stringify({
          type: 'user',
          isSidechain: false,
          uuid: 'u1',
          message: { role: 'user', content: 'Run tests' },
        }),
        JSON.stringify({
          type: 'assistant',
          isSidechain: false,
          uuid: 'a1',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'toolu_1',
                name: 'Bash',
                input: { command: 'npm test -- --grep tool', description: 'Run tool tests' },
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          isSidechain: false,
          uuid: 'u2',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_1',
                content: 'FAIL expected 1 to be 2',
                is_error: true,
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          isSidechain: false,
          uuid: 'a2',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Found a failing test.' }],
          },
        }),
      ].join('\n') + '\n',
    )

    const result = await readClaudeTranscriptTail(filePath, { limit: 10 })
    expect(result.turns).toHaveLength(1)
    const tool = result.turns[0]!.items.find(item => item.kind === 'tool')
    expect(tool).toMatchObject({
      id: 'toolu_1',
      kind: 'tool',
      activity: { kind: 'tool', state: 'failed', name: 'Bash' },
    })
    expect(tool!.text).toContain('"command": "npm test -- --grep tool"')
    expect(tool!.text).toContain('\n\noutput:\nFAIL expected 1 to be 2')
  })

  it('preserves full unredacted args in Antigravity and Aiden transcripts and live turn projections', async () => {
    const root = await makeTempDir('cx-agy-aiden-tool-args-')
    const agyPath = path.join(root, 'transcript.jsonl')
    await writeFile(
      agyPath,
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          content: '<USER_REQUEST>Inspect file</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            {
              name: 'run_command',
              args: { CommandLine: 'git diff --stat', Cwd: '/Users/dev/repo' },
            },
          ],
          content: 'Checked diff.',
        }),
      ].join('\n') + '\n',
    )

    const agy = await readAntigravityTranscriptTail(agyPath, { limit: 10 })
    const agyTool = agy.turns[0]!.items.find(item => item.kind === 'tool')
    expect(agyTool?.text).toContain('"CommandLine": "git diff --stat"')
    expect(agyTool?.text).toContain('"Cwd": "/Users/dev/repo"')

    const aidenDir = path.join(root, 'aiden')
    await mkdir(aidenDir, { recursive: true })
    await writeFile(
      path.join(aidenDir, 'prompts.json'),
      JSON.stringify([
        {
          model_name: 'gpt-6.1-terra',
          prompts: [
            { role: 'human', id: 'p1', content: 'List files' },
            {
              role: 'ai',
              id: 'p2',
              content: '',
              tool_calls: [{ id: 'tc-1', name: 'exec', arguments: { cmd: 'ls -la', workdir: '/tmp/work' } }],
            },
            { role: 'tool', id: 'p3', tool_call_id: 'tc-1', content: 'total 4\nREADME.md' },
            { role: 'ai', id: 'p4', content: 'Listed files.' },
          ],
        },
      ]),
    )

    const aiden = await readAidenSessionTail(aidenDir, { limit: 10 })
    const aidenTool = aiden.turns[0]!.items.find(item => item.kind === 'tool')
    expect(aidenTool?.text).toContain('"cmd": "ls -la"')
    expect(aidenTool?.text).toContain('\n\noutput:\ntotal 4\nREADME.md')

    const live = projectTurns([
      {
        id: 't-live',
        status: 'completed',
        items: [
          {
            id: 'fc-live',
            type: 'fileChange',
            status: 'completed',
            changes: [{ path: 'src/app.ts', kind: 'update' }],
          },
          {
            id: 'ws-live',
            type: 'webSearch',
            status: 'completed',
            query: 'cordisx tool projection',
          },
        ],
      },
    ])
    expect(live[0]!.items[0]!.text).toContain('"path": "src/app.ts"')
    expect(live[0]!.items[1]!.text).toContain('"query": "cordisx tool projection"')
  })
})
