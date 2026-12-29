import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { createWriteStream } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServiceCodexPlatform } from '../packages/cli/src/cli/service-codex-platform.js'
import {
  executeServiceTaskRequest,
  parseServiceTaskRequest,
} from '../packages/cli/src/cli/service-renderer-task-operations.js'
import { ControlPlaneService } from '../packages/cli/src/control-plane/service.js'
import {
  AGY_LOCAL_PROVIDER_ID,
  AIDEN_LOCAL_PROVIDER_ID,
  CLAUDE_LOCAL_PROVIDER_ID,
  extractSearchQueryTarget,
  LocalMultiRuntimeHistoryCatalog,
  parseAgyAnnotationPbtxt,
  readCodexRolloutTail,
} from '../packages/cli/src/local-history/index.js'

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

async function writeLinesStream(filePath: string, generator: () => Iterable<string>): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true })
  await new Promise<void>((resolve, reject) => {
    const stream = createWriteStream(filePath, { encoding: 'utf8' })
    stream.on('error', reject)
    stream.on('finish', () => resolve())
    const iter = generator()[Symbol.iterator]()
    const pump = () => {
      while (true) {
        const next = iter.next()
        if (next.done) {
          stream.end()
          return
        }
        if (!stream.write(`${next.value}\n`)) {
          stream.once('drain', pump)
          return
        }
      }
    }
    pump()
  })
}

describe('LocalMultiRuntimeHistoryCatalog & streaming raw transcript reader', () => {
  it('tails a 120 MB+ Codex rollout JSONL backwards from EOF in <250ms with bounded memory and exact cursor pagination', async () => {
    const root = await makeTempDir('cx-huge-rollout-')
    const rolloutPath = path.join(
      root,
      'sessions/2026/11/28/rollout-2026-11-28T23-03-13-01a222ae-8954-7a72-aad3-dc0467ec7bc1.jsonl',
    )
    const totalTurns = 65
    const fillerBlob = 'X'.repeat(1_800_000) // ~1.8 MB per turn -> ~117 MB total file!

    await writeLinesStream(rolloutPath, function*() {
      yield JSON.stringify({
        timestamp: '2026-11-28T15:03:14.081Z',
        ordinal: 0,
        type: 'session_meta',
        payload: {
          session_id: '01a222ae-8954-7a72-aad3-dc0467ec7bc1',
          cwd: '/Volumes/SSD002-Dev/projects/cordisxmono',
        },
      })
      for (let i = 1; i <= totalTurns; i += 1) {
        const turnId = `turn-${String(i).padStart(4, '0')}`
        yield JSON.stringify({
          type: 'event_msg',
          payload: { type: 'task_started', turn_id: turnId },
        })
        if (i === 1) {
          yield JSON.stringify({
            type: 'response_item',
            payload: {
              type: 'message',
              id: 'msg-agents-preamble',
              role: 'user',
              content: [{ type: 'input_text', text: '# AGENTS.md instructions\nDo not render injected preamble' }],
            },
          })
        }
        yield JSON.stringify({
          type: 'world_state',
          payload: { full: true, blob: fillerBlob },
        })
        yield JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            id: `u-resp-${i}`,
            role: 'user',
            content: [{ type: 'input_text', text: `第 ${i} 轮用户提问：请检查原始历史分页` }],
            internal_chat_message_metadata_passthrough: { turn_id: turnId, content_item_kinds: ['user.text'] },
          },
        })
        yield JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            turn_id: turnId,
            item: {
              type: 'UserMessage',
              id: `u-item-${i}`,
              client_id: `client-${i}`,
              content: [{ type: 'text', text: `第 ${i} 轮用户提问：请检查原始历史分页` }],
            },
          },
        })
        yield JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'reasoning',
            id: `rs-${i}`,
            summary: [{ type: 'summary_text', text: `思考第 ${i} 轮` }],
            internal_chat_message_metadata_passthrough: { turn_id: turnId },
          },
        })
        yield JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'custom_tool_call',
            id: `tool-${i}`,
            status: 'completed',
            name: 'exec_command',
            internal_chat_message_metadata_passthrough: { turn_id: turnId },
          },
        })
        yield JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'custom_tool_call_output',
            id: `tool-out-${i}`,
            output: fillerBlob,
          },
        })
        yield JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            id: `a-msg-${i}`,
            role: 'assistant',
            content: [{ type: 'output_text', text: `第 ${i} 轮助手回复：已完成直接流式加载。` }],
            internal_chat_message_metadata_passthrough: { turn_id: turnId },
          },
        })
        yield JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'task_complete',
            turn_id: turnId,
            last_agent_message: `第 ${i} 轮助手回复：已完成直接流式加载。`,
          },
        })
      }
    })

    const heapBefore = process.memoryUsage().heapUsed
    const started = performance.now()
    const page1 = await readCodexRolloutTail(rolloutPath, { limit: 30 })
    const elapsedMs = performance.now() - started
    const heapDeltaMb = (process.memoryUsage().heapUsed - heapBefore) / (1024 * 1024)

    expect(elapsedMs).toBeLessThan(250)
    expect(heapDeltaMb).toBeLessThan(30)
    expect(page1.turns).toHaveLength(30)
    expect(page1.turns[0]!.id).toBe('turn-0036')
    expect(page1.turns[29]!.id).toBe('turn-0065')
    expect(page1.hasOlderTurns).toBe(true)
    expect(page1.nextBeforeCursor).toMatch(/^v1:\d+$/u)

    // Verify deduplicated user message + reasoning + tool activity + assistant message on turn 65.
    const latestTurn = page1.turns[29]!
    expect(latestTurn.items.filter(i => i.kind === 'user-message')).toHaveLength(1)
    expect(latestTurn.items.find(i => i.kind === 'user-message')?.text).toBe('第 65 轮用户提问：请检查原始历史分页')
    expect(latestTurn.items.some(i => i.kind === 'reasoning' && i.text === '思考第 65 轮')).toBe(true)
    expect(latestTurn.items.some(i => i.kind === 'tool' && i.activity?.name === 'exec_command')).toBe(true)
    expect(latestTurn.items.filter(i => i.kind === 'assistant-message')).toHaveLength(1)

    const page2 = await readCodexRolloutTail(rolloutPath, { limit: 30, beforeCursor: page1.nextBeforeCursor })
    expect(page2.turns).toHaveLength(30)
    expect(page2.turns[0]!.id).toBe('turn-0006')
    expect(page2.turns[29]!.id).toBe('turn-0035')
    expect(page2.hasOlderTurns).toBe(true)

    const page3 = await readCodexRolloutTail(rolloutPath, { limit: 30, beforeCursor: page2.nextBeforeCursor })
    expect(page3.turns).toHaveLength(5)
    expect(page3.turns[0]!.id).toBe('turn-0001')
    expect(page3.turns[4]!.id).toBe('turn-0005')
    expect(page3.hasOlderTurns).toBe(false)
    expect(page3.nextBeforeCursor).toBeUndefined()
    // Verify injected `# AGENTS.md instructions` preamble on turn 1 was stripped cleanly.
    expect(page3.turns[0]!.items.some(i => i.text?.includes('AGENTS.md'))).toBe(false)
  })

  it('discovers all Codex model_providers, custom renamed titles, native pins/sections/projects, and merges Antigravity, Claude Code, and Aiden', async () => {
    const root = await makeTempDir('cx-multiruntime-')
    const codexHome = path.join(root, '.codex')
    const agyHome = path.join(root, '.gemini/antigravity')
    const claudeHome = path.join(root, '.claude')
    const aidenHome = path.join(root, '.aiden')
    const cacheDir = path.join(root, 'cache')
    await mkdir(codexHome, { recursive: true })
    await mkdir(path.join(agyHome, 'annotations'), { recursive: true })

    // 1. Seed Codex state_5.sqlite + .codex-global-state.json + rollout files.
    const rolloutOpenai = path.join(
      codexHome,
      'sessions/2026/11/28/rollout-2026-11-28T23-03-13-01a222ae-8954-7a72-aad3-dc0467ec7bc1.jsonl',
    )
    const rolloutAidenProvider = path.join(
      codexHome,
      'sessions/2026/12/03/rollout-2026-12-03T16-13-49-01a23af7-859e-74b0-a5f1-48f2a0ffb9a4.jsonl',
    )
    await mkdir(path.dirname(rolloutOpenai), { recursive: true })
    await mkdir(path.dirname(rolloutAidenProvider), { recursive: true })
    await writeFile(
      rolloutOpenai,
      [
        JSON.stringify({
          type: 'event_msg',
          payload: { type: 'task_started', turn_id: 't-cordisx' },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            turn_id: 't-cordisx',
            item: { type: 'UserMessage', id: 'u1', content: [{ type: 'text', text: '继续 CordisX 工作' }] },
          },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: { type: 'task_complete', turn_id: 't-cordisx', last_agent_message: '好的，继续推进 CordisX。' },
        }),
      ].join('\n') + '\n',
    )
    await writeFile(
      rolloutAidenProvider,
      [
        JSON.stringify({
          type: 'event_msg',
          payload: { type: 'task_started', turn_id: 't-miniapp' },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            turn_id: 't-miniapp',
            item: { type: 'UserMessage', id: 'u2', content: [{ type: 'text', text: 'hi' }] },
          },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: { type: 'task_complete', turn_id: 't-miniapp', last_agent_message: 'Hi! Miniapp agent ready.' },
        }),
      ].join('\n') + '\n',
    )

    const codexDb = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'))
    codexDb.exec(`
      CREATE TABLE thread_sections (id TEXT PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, position INTEGER NOT NULL);
      CREATE TABLE project_roots (project_id TEXT NOT NULL, position INTEGER NOT NULL, path TEXT NOT NULL);
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        rollout_path TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        model_provider TEXT NOT NULL,
        cwd TEXT NOT NULL,
        title TEXT NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        model TEXT,
        reasoning_effort TEXT,
        preview TEXT NOT NULL DEFAULT '',
        recency_at_ms INTEGER NOT NULL DEFAULT 0,
        name TEXT,
        is_pinned INTEGER NOT NULL DEFAULT 0,
        thread_section_id TEXT,
        section_position INTEGER,
        project_id TEXT
      );
    `)
    codexDb.prepare('INSERT INTO thread_sections VALUES (?, ?)').run('sec-pinned', 'Pinned')
    codexDb.prepare('INSERT INTO thread_sections VALUES (?, ?)').run('sec-miniapp', 'miniappmono')
    codexDb.prepare('INSERT INTO thread_sections VALUES (?, ?)').run('sec-game', 'Game')
    codexDb.prepare('INSERT INTO projects VALUES (?, ?, ?)').run('proj-cordisx', 'cordisxmono', 0)
    codexDb.prepare('INSERT INTO project_roots VALUES (?, ?, ?)').run(
      'proj-cordisx',
      0,
      '/Volumes/SSD002-Dev/projects/cordisx/cordisxmono',
    )
    codexDb.prepare(`
      INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      '01a222ae-8954-7a72-aad3-dc0467ec7bc1',
      rolloutOpenai,
      1795878193,
      1796746192,
      'openai',
      '/Volumes/SSD002-Dev/projects/cordisx/cordisxmono',
      '好的，以后 CordisX 的工作就在这个对话继续',
      0,
      'gpt-6.1-terra',
      'xhigh',
      'cordisx preview',
      1796745798000,
      'cordisx',
      0,
      'sec-pinned',
      10,
      null,
    )
    codexDb.prepare(`
      INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      '01a23af7-859e-74b0-a5f1-48f2a0ffb9a4',
      rolloutAidenProvider,
      1796285629,
      1796760191,
      'aiden',
      '/Users/bytedance/Documents/Codex/2026-12-03/hi',
      'hi',
      0,
      'gpt-6.1-terra',
      'xhigh',
      'hi',
      1796760081000,
      'miniapp agent',
      0,
      'sec-miniapp',
      20,
      null,
    )
    codexDb.close()

    await writeFile(
      path.join(codexHome, '.codex-global-state.json'),
      JSON.stringify({
        'pinned-thread-ids': ['01a222ae-8954-7a72-aad3-dc0467ec7bc1'],
        'pinned-project-ids': ['/Users/bytedance/projects/fe/miniapp-mono'],
        'local-projects': {
          'local-miniapp': {
            id: 'local-miniapp',
            name: 'miniapp-mono',
            rootPaths: ['/Users/bytedance/projects/fe/miniapp-mono'],
          },
        },
        'projectless-thread-ids': ['01a23af7-859e-74b0-a5f1-48f2a0ffb9a4'],
      }),
    )

    // 2. Seed Antigravity DB + pbtxt annotation + transcript.jsonl (plus a subagent child conversation).
    const agyId = 'd6785294-4a13-4e7a-8e6e-54224c85fea9'
    const agyChildId = '3c57e76c-4d97-424b-bea2-053be5e05eb6'
    const agyTranscript = path.join(agyHome, 'brain', agyId, '.system_generated/logs/transcript.jsonl')
    const agyChildTranscript = path.join(agyHome, 'brain', agyChildId, '.system_generated/logs/transcript.jsonl')
    await mkdir(path.dirname(agyTranscript), { recursive: true })
    await mkdir(path.dirname(agyChildTranscript), { recursive: true })
    await writeFile(
      path.join(agyHome, 'annotations', `${agyId}.pbtxt`),
      'title:"Antigravity 置顶架构讨论" pinned:true last_user_view_time:{seconds:1796761085}',
    )
    await writeFile(
      agyTranscript,
      [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          content:
            '<USER_REQUEST>\n帮我合并 Antigravity 对话历史\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-09\n</ADDITIONAL_METADATA>',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          model: 'gemini-4-neon-high',
          thinking: '检查本地 transcript 结构',
          tool_calls: [{ name: 'read_file' }],
          content: '已经为你合并加载 Antigravity 的对话与置顶元数据。',
        }),
      ].join('\n') + '\n',
    )
    await writeFile(
      agyChildTranscript,
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        content: '<USER_REQUEST>子代理任务</USER_REQUEST>',
      }) + '\n',
    )

    const agyDb = new DatabaseSync(path.join(agyHome, 'conversation_summaries.db'))
    agyDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        preview TEXT NOT NULL DEFAULT '',
        last_modified_time TEXT NOT NULL,
        workspace_uris TEXT NOT NULL,
        project_id TEXT NOT NULL DEFAULT '',
        parent_conversation_id TEXT NOT NULL DEFAULT '',
        nesting_depth INTEGER NOT NULL DEFAULT 0,
        group_id TEXT NOT NULL DEFAULT ''
      );
    `)
    agyDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      agyId,
      'Old Title',
      '帮我合并 Antigravity 对话历史',
      '2026-12-09T04:10:00Z',
      '["file:///Volumes/SSD002-Dev/projects/cordisx/cordisxmono"]',
      'cordisxmono',
      '',
      0,
      'agy-arch',
    )
    agyDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      agyChildId,
      'Child Worker',
      '子代理任务',
      '2026-12-09T04:11:00Z',
      '[]',
      '',
      agyId,
      1,
      '',
    )
    agyDb.close()

    // 3. Seed Claude Code transcript.
    const claudeId = '0a42eea7-c9cc-48d6-8319-17450e857514'
    const claudeFile = path.join(claudeHome, 'projects/-Users-bytedance-inkra', `${claudeId}.jsonl`)
    await mkdir(path.dirname(claudeFile), { recursive: true })
    await writeFile(
      claudeFile,
      [
        JSON.stringify({
          type: 'user',
          isSidechain: false,
          uuid: 'c-u1',
          cwd: '/Users/bytedance/projects/inkra',
          timestamp: '2026-12-05T10:00:00Z',
          message: { role: 'user', content: '<system-reminder>ignore me</system-reminder>\n优化 Inkra 侧栏性能' },
        }),
        JSON.stringify({
          type: 'assistant',
          isSidechain: false,
          uuid: 'c-a1',
          message: {
            model: 'claude-opus-5-5',
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: '分析渲染瓶颈' },
              { type: 'tool_use', id: 'tu-1', name: 'Read' },
              { type: 'text', text: '已完成 Inkra 侧栏 SWR 缓存优化。' },
            ],
          },
        }),
        JSON.stringify({ type: 'custom-title', customTitle: 'Inkra 侧栏优化', sessionId: claudeId }),
      ].join('\n') + '\n',
    )

    // 4. Seed Aiden transcript.
    const aidenId = '02b6ce73-5fa9-4f40-aa89-da2d0117c6d5'
    const aidenLogDir = path.join(aidenHome, 'log', aidenId)
    await mkdir(aidenLogDir, { recursive: true })
    await writeFile(
      path.join(aidenLogDir, 'agent.log'),
      `[2026-12-06 01:45:51] [INFO] [session:${aidenId}] [cwd:/Users/bytedance/projects/fe/miniapp-mono] Ready\n`,
    )
    await writeFile(
      path.join(aidenLogDir, 'prompts.json'),
      JSON.stringify([
        {
          agent_name: 'tmates',
          model_name: 'gpt-6.1-terra',
          prompts: [
            { role: 'human', id: 'p1', content: '<system-reminder>auto</system-reminder>\n检查 Aiden 本地会话同步' },
            { role: 'ai', id: 'p2', content: 'Aiden 本地会话已正常同步。' },
          ],
        },
      ]),
    )

    const catalog = new LocalMultiRuntimeHistoryCatalog({
      cacheDirectory: cacheDir,
      codexHome,
      antigravityHome: agyHome,
      claudeHome,
      aidenHome,
      prewarm: false,
    })

    const listed = await catalog.list({ limit: 30 })
    expect(listed.ok).toBe(true)
    if (!listed.ok) return

    // Top-level sessions: 2 Codex + 1 Antigravity (child hidden!) + 1 Claude Code + 1 Aiden = 5!
    expect(listed.value.sessions).toHaveLength(5)
    expect(listed.value.nativeGroups).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'miniappmono', runtime: 'codex' }),
        expect.objectContaining({ name: 'Game', runtime: 'codex' }),
      ]),
    )
    expect(listed.value.nativeProjects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'cordisxmono' }),
        expect.objectContaining({ name: 'miniapp-mono', pinned: true }),
      ]),
    )

    // Pinned items come first on Page 1 (`01a222ae` from Codex Pinned section + `agyId` from Antigravity pbtxt).
    const cordisxSession = listed.value.sessions.find(s =>
      s.ref.remoteSessionId === '01a222ae-8954-7a72-aad3-dc0467ec7bc1'
    )!
    expect(cordisxSession).toMatchObject({
      title: 'cordisx',
      pinned: true,
      runtime: 'codex',
      runtimeId: 'codex',
      projectName: 'cordisxmono',
    })

    const miniappAgent = listed.value.sessions.find(s =>
      s.ref.remoteSessionId === '01a23af7-859e-74b0-a5f1-48f2a0ffb9a4'
    )!
    expect(miniappAgent).toMatchObject({
      ref: { providerId: 'aiden', remoteSessionId: '01a23af7-859e-74b0-a5f1-48f2a0ffb9a4' },
      title: 'miniapp agent',
      groupName: 'miniappmono',
      runtime: 'codex',
    })

    const agySession = listed.value.sessions.find(s => s.ref.remoteSessionId === agyId)!
    expect(agySession).toMatchObject({
      ref: { providerId: AGY_LOCAL_PROVIDER_ID, remoteSessionId: agyId },
      title: 'Antigravity 置顶架构讨论',
      pinned: true,
      runtime: 'agy',
      runtimeId: 'agy',
      projectName: 'cordisxmono',
    })

    // Search by custom renamed title ("miniapp agent") AND by pasted URI ("codex://threads/01a23af7-...").
    const searchByCustomTitle = await catalog.list({ searchTerm: 'miniapp agent', includePinned: false })
    expect(searchByCustomTitle.ok && searchByCustomTitle.value.sessions.map(s => s.ref.remoteSessionId)).toEqual([
      '01a23af7-859e-74b0-a5f1-48f2a0ffb9a4',
    ])

    const searchByCodexUri = await catalog.list({
      searchTerm: 'codex://threads/01a23af7-859e-74b0-a5f1-48f2a0ffb9a4',
      includePinned: false,
    })
    expect(searchByCodexUri.ok && searchByCodexUri.value.sessions.map(s => s.ref.remoteSessionId)).toEqual([
      '01a23af7-859e-74b0-a5f1-48f2a0ffb9a4',
    ])

    // Subagent child conversation hidden in normal browse, but found when searched by `conversation://<child-id>`!
    const searchChildUri = await catalog.list({ searchTerm: `conversation://${agyChildId}`, includePinned: false })
    expect(searchChildUri.ok && searchChildUri.value.sessions.map(s => s.ref.remoteSessionId)).toEqual([agyChildId])

    // Verify Platform + ServiceRendererTaskOperations + ControlPlaneService read ANY providerId unconditionally even when Codex backend is offline!
    const platform = createServiceCodexPlatform({
      backend: {
        models: vi.fn(async () => {
          throw new Error('SERVICE_RUNTIME_UNAVAILABLE')
        }),
        nativeRequest: vi.fn(async () => {
          throw new Error('SERVICE_RUNTIME_UNAVAILABLE')
        }) as never,
      },
      stateDirectory: path.join(root, 'state'),
      generation: 'gen-1',
      localHistory: catalog,
    })

    try {
      expect(platform.status().supportedCapabilities).toEqual(
        expect.arrayContaining(['tasks.catalog.read', 'tasks.content.read']),
      )

      // Read `providerId="openai"` session through `parseServiceTaskRequest` + `withExactProviderGeneration` + `executeServiceTaskRequest`
      const parsedReq = parseServiceTaskRequest('read', {
        session: { providerId: 'openai', remoteSessionId: '01a222ae-8954-7a72-aad3-dc0467ec7bc1' },
        limit: 20,
      })
      const rpcResult = await platform.withExactProviderGeneration!(
        'openai',
        async adapter =>
          await executeServiceTaskRequest({
            request: parsedReq,
            scope: {
              providers: ['openai'],
              sessions: [{ providerId: 'openai', remoteSessionId: '01a222ae-8954-7a72-aad3-dc0467ec7bc1' }],
            },
            platform: { ...adapter, listTasks: q => platform.listTasks(q) },
            current: () => true,
            markEffect: () => {},
          }),
      )
      expect(rpcResult).toMatchObject({
        ok: true,
        value: {
          ref: { providerId: 'openai', remoteSessionId: '01a222ae-8954-7a72-aad3-dc0467ec7bc1' },
          title: 'cordisx',
          historySource: 'raw-transcript',
          turns: [
            expect.objectContaining({
              items: expect.arrayContaining([
                expect.objectContaining({ kind: 'user-message', text: '继续 CordisX 工作' }),
                expect.objectContaining({ kind: 'assistant-message', text: '好的，继续推进 CordisX。' }),
              ]),
            }),
          ],
        },
      })

      // Read Antigravity, Claude Code, and Aiden transcripts directly!
      const agyRead = await platform.readTask({
        session: { providerId: AGY_LOCAL_PROVIDER_ID, remoteSessionId: agyId },
      })
      expect(agyRead.ok && agyRead.value.turns[0]?.items).toEqual([
        expect.objectContaining({ kind: 'user-message', text: '帮我合并 Antigravity 对话历史' }),
        expect.objectContaining({ kind: 'reasoning', text: '检查本地 transcript 结构' }),
        expect.objectContaining({ kind: 'tool', text: 'read_file' }),
        expect.objectContaining({
          kind: 'assistant-message',
          text: '已经为你合并加载 Antigravity 的对话与置顶元数据。',
        }),
      ])

      const claudeRead = await platform.readTask({
        session: { providerId: CLAUDE_LOCAL_PROVIDER_ID, remoteSessionId: claudeId },
      })
      expect(claudeRead.ok && claudeRead.value.turns[0]?.items).toEqual([
        expect.objectContaining({ kind: 'user-message', text: '优化 Inkra 侧栏性能' }),
        expect.objectContaining({ kind: 'reasoning', text: '分析渲染瓶颈' }),
        expect.objectContaining({ kind: 'tool', text: 'Read' }),
        expect.objectContaining({ kind: 'assistant-message', text: '已完成 Inkra 侧栏 SWR 缓存优化。' }),
      ])

      const controlPlane = new ControlPlaneService({
        stateDirectory: path.join(root, 'cp-state'),
        configPath: path.join(root, 'cordisx.config.json'),
        platform: () => platform,
      })
      const cpAiden = await controlPlane.getTask({ providerId: AIDEN_LOCAL_PROVIDER_ID, sessionId: aidenId })
      expect(cpAiden).toMatchObject({
        ok: true,
        task: {
          runtimeId: 'aiden',
          sessionId: aidenId,
          turns: [
            expect.objectContaining({
              items: [
                expect.objectContaining({ kind: 'user-message', text: '检查 Aiden 本地会话同步' }),
                expect.objectContaining({ kind: 'assistant-message', text: 'Aiden 本地会话已正常同步。' }),
              ],
            }),
          ],
        },
      })
      await controlPlane.close()

      // Touch `.codex-global-state.json` mtime to verify incremental cache invalidation AND
      // confirm SQLite `thread_sections` Pinned remains authoritative over stale `pinned-thread-ids`.
      const future = new Date(Date.now() + 5000)
      await writeFile(
        path.join(codexHome, '.codex-global-state.json'),
        JSON.stringify({
          'pinned-thread-ids': [
            '01a222ae-8954-7a72-aad3-dc0467ec7bc1',
            '01a23af7-859e-74b0-a5f1-48f2a0ffb9a4',
          ],
          'thread-titles': {
            titles: {
              '01a23af7-859e-74b0-a5f1-48f2a0ffb9a4': 'miniapp agent refreshed',
            },
          },
        }),
      )
      await utimes(path.join(codexHome, '.codex-global-state.json'), future, future)
      const relisted = await catalog.list({ limit: 30 })
      const relistedMiniapp = relisted.ok
        ? relisted.value.sessions.find(s => s.ref.remoteSessionId === '01a23af7-859e-74b0-a5f1-48f2a0ffb9a4')
        : undefined
      expect(relistedMiniapp?.pinned).toBe(false)
      expect(
        relisted.ok
          && relisted.value.sessions.find(s => s.ref.remoteSessionId === '01a222ae-8954-7a72-aad3-dc0467ec7bc1')
            ?.pinned,
      ).toBe(true)
    } finally {
      await platform.close()
      catalog.close()
      await catalog.flush()
    }
  })

  it('treats SQLite thread_sections Pinned as authoritative over stale .codex-global-state.json pinned-thread-ids and preserves section_position ASC order', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'cordisx-codex-pins-'))
    tempDirs.push(tmp)
    const dbPath = path.join(tmp, 'state_5.sqlite')
    const db = new DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE thread_sections (id TEXT PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        rollout_path TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        model_provider TEXT NOT NULL,
        cwd TEXT NOT NULL,
        title TEXT NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        model TEXT,
        reasoning_effort TEXT,
        first_user_message TEXT NOT NULL DEFAULT '',
        recency_at_ms INTEGER,
        name TEXT,
        is_pinned INTEGER NOT NULL DEFAULT 0,
        thread_section_id TEXT,
        section_position INTEGER,
        project_id TEXT
      );
    `)
    db.prepare('INSERT INTO thread_sections VALUES (?, ?)').run('sec-pinned', 'Pinned')
    db.prepare('INSERT INTO thread_sections VALUES (?, ?)').run('sec-other', 'Other')
    const insert = db.prepare(
      'INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    insert.run(
      'pin-second',
      '/tmp/r1.jsonl',
      1000,
      2000,
      'openai',
      '/tmp',
      'Second Pin',
      0,
      'gpt-5',
      null,
      '',
      2000000,
      'Second Pin',
      0,
      'sec-pinned',
      20,
      null,
    )
    insert.run(
      'pin-first',
      '/tmp/r2.jsonl',
      1000,
      1500,
      'openai',
      '/tmp',
      'First Pin',
      0,
      'gpt-5',
      null,
      '',
      1500000,
      'First Pin',
      0,
      'sec-pinned',
      10,
      null,
    )
    insert.run(
      'stale-unpinned',
      '/tmp/r3.jsonl',
      1000,
      3000,
      'openai',
      '/tmp',
      'Stale Unpinned',
      0,
      'gpt-5',
      null,
      '',
      3000000,
      'Stale Unpinned',
      0,
      'sec-other',
      1,
      null,
    )
    insert.run(
      'archived-pin',
      '/tmp/r4.jsonl',
      1000,
      2500,
      'openai',
      '/tmp',
      'Archived Pin',
      1,
      'gpt-5',
      null,
      '',
      2500000,
      'Archived Pin',
      1,
      'sec-pinned',
      5,
      null,
    )
    db.close()

    await writeFile(
      path.join(tmp, '.codex-global-state.json'),
      JSON.stringify({ 'pinned-thread-ids': ['stale-unpinned', 'pin-second', 'pin-first'] }),
    )

    const { CodexLocalDiscovery } = await import('../packages/cli/src/local-history/codex-discovery.js')
    const batch = await new CodexLocalDiscovery(tmp).discover()
    const pinned = batch.sessions
      .filter(s => s.pinned)
      .sort((a, b) => (a.pinnedOrder ?? 999) - (b.pinnedOrder ?? 999))
    expect(pinned.map(s => [s.remoteSessionId, s.pinnedOrder])).toEqual([
      ['pin-first', 10],
      ['pin-second', 20],
    ])
    expect(batch.sessions.find(s => s.remoteSessionId === 'stale-unpinned')?.pinned).toBe(false)
    expect(batch.sessions.find(s => s.remoteSessionId === 'archived-pin')?.pinned).toBe(false)
  })

  it('decodes octal UTF-8 pbtxt annotations and task URI search targets cleanly', () => {
    // Octal UTF-8 for "中文" (\344\270\255\346\226\207)
    const parsed = parseAgyAnnotationPbtxt('title:"\\344\\270\\255\\346\\226\\207" pinned:true archived:false')
    expect(parsed).toEqual({ title: '中文', pinned: true, archived: false })

    expect(extractSearchQueryTarget('codex://threads/01a23af7-859e-74b0-a5f1-48f2a0ffb9a4')).toEqual({
      needle: '01a23af7-859e-74b0-a5f1-48f2a0ffb9a4',
      exactIdHint: '01a23af7-859e-74b0-a5f1-48f2a0ffb9a4',
    })
    expect(
      extractSearchQueryTarget(
        'http://127.0.0.1:57870/manager/app/conversations%3Aopen-web/web-chat-session?p.providerId=%22openai%22&p.sessionId=%2201a222ae-8954-7a72-aad3-dc0467ec7bc1%22',
      ),
    ).toEqual({
      needle: '01a222ae-8954-7a72-aad3-dc0467ec7bc1',
      exactIdHint: '01a222ae-8954-7a72-aad3-dc0467ec7bc1',
    })
  })

  it('unwraps valid @cordisx/message/2 previews while preserving malformed literals and multi-block Codex fallback titles', async () => {
    const { cleanSingleLinePreview } = await import('../packages/cli/src/local-history/types.js')
    const { CodexLocalDiscovery } = await import('../packages/cli/src/local-history/codex-discovery.js')
    const header =
      '@cordisx/message/2 {"v":1,"kind":"agent-delegated","operationId":"op-preview","source":{"originSession":{"sessionId":"src-preview"}}}'
    expect(cleanSingleLinePreview(`${header}\n[TSK-050 阶段回报]\n完成验证`)).toBe('[TSK-050 阶段回报] 完成验证')
    expect(cleanSingleLinePreview('@cordisx/message/2 {broken')).toBe('@cordisx/message/2 {broken')

    const tmp = await makeTempDir('cordisx-codex-envelope-discovery-')
    const sessionDir = path.join(tmp, 'sessions', '2026', '12', '30')
    await mkdir(sessionDir, { recursive: true })
    const rolloutPath = path.join(sessionDir, 'rollout-delegated.jsonl')
    const lines = [
      JSON.stringify({
        type: 'session_meta',
        payload: { session_id: 'delegated-sess-1', cwd: '/tmp/demo', model_provider: 'openai' },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: {
            type: 'UserMessage',
            content: [
              { type: 'text', text: header },
              { type: 'text', text: '[TSK-050 阶段回报] 全部验证通过' },
            ],
          },
        },
      }),
    ]
    await writeFile(rolloutPath, lines.join('\n') + '\n')

    const batch = await new CodexLocalDiscovery(tmp).discover()
    const found = batch.sessions.find(s => s.remoteSessionId === 'delegated-sess-1')
    expect(found?.title).toBe('[TSK-050 阶段回报] 全部验证通过')
    expect(found?.preview).toBe('[TSK-050 阶段回报] 全部验证通过')
  })

  it('merge-sorts liveExtras (e.g. older Mesh sessions) and local indexed sessions by descending timestamp across pages', async () => {
    const tmp = await makeTempDir('cordisx-catalog-merge-sort-')
    const sessionDir = path.join(tmp, 'sessions', '2026', '12', '29')
    await mkdir(sessionDir, { recursive: true })
    const rolloutPath = path.join(sessionDir, 'rollout-local-new.jsonl')
    await writeFile(
      rolloutPath,
      [
        JSON.stringify({
          type: 'session_meta',
          payload: { session_id: 'local-dec', cwd: '/tmp', model_provider: 'aiden' },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            item: { type: 'UserMessage', content: [{ type: 'text', text: 'Fresh local chat' }] },
          },
        }),
      ].join('\n') + '\n',
    )
    const decTime = new Date('2026-12-29T19:00:00.000Z')
    await utimes(rolloutPath, decTime, decTime)

    const makeLive = (id: string, iso: string) => ({
      contract: 'cordisx.platform-session/v1' as const,
      schemaVersion: 1 as const,
      ref: { providerId: 'mesh:peer:openai', remoteSessionId: id },
      hostId: 'mesh:peer',
      runtime: 'codex' as const,
      runtimeId: 'codex',
      model: { providerId: 'mesh:peer:openai', modelId: 'gpt-6' },
      cwd: '/tmp',
      title: id,
      state: 'active' as const,
      createdAt: iso,
      updatedAt: iso,
    })

    const extraLive = [
      makeLive('mesh-oct-1', '2026-10-20T01:00:00.000Z'),
      makeLive('mesh-oct-2', '2026-10-21T01:00:00.000Z'),
      makeLive('mesh-oct-3', '2026-10-22T01:00:00.000Z'),
      makeLive('mesh-oct-4', '2026-10-23T01:00:00.000Z'),
      makeLive('mesh-oct-5', '2026-10-24T01:00:00.000Z'),
      makeLive('mesh-dec-newest', '2026-12-30T01:00:00.000Z'),
    ]

    const catalog = new LocalMultiRuntimeHistoryCatalog({
      codexHome: tmp,
      antigravityHome: path.join(tmp, 'empty-agy'),
      claudeHome: path.join(tmp, 'empty-claude'),
      aidenHome: path.join(tmp, 'empty-aiden'),
    })
    const page1 = await catalog.list({ limit: 2 }, extraLive)
    expect(page1.ok).toBe(true)
    if (!page1.ok) return
    expect(page1.value.sessions.map(s => s.ref.remoteSessionId)).toEqual(['mesh-dec-newest', 'local-dec'])
    expect(page1.value.nextCursor).toBeTruthy()

    const page2 = await catalog.list({ limit: 2, cursor: page1.value.nextCursor }, extraLive)
    expect(page2.ok).toBe(true)
    if (!page2.ok) return
    expect(page2.value.sessions.map(s => s.ref.remoteSessionId)).toEqual(['mesh-oct-5', 'mesh-oct-4'])
    expect(page2.value.nextCursor).toBeTruthy()

    const page3 = await catalog.list({ limit: 2, cursor: page2.value.nextCursor }, extraLive)
    expect(page3.ok).toBe(true)
    if (!page3.ok) return
    expect(page3.value.sessions.map(s => s.ref.remoteSessionId)).toEqual(['mesh-oct-3', 'mesh-oct-2'])
  })
})
