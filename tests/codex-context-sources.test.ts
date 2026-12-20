import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readTaskWithLocalHistoryFallback } from '../packages/cli/src/cli/service-local-history-router.js'
import type { CordisXContextSourceItem, CordisXSessionProjection } from '../packages/cli/src/contracts.js'
import { PlatformProviderProjection } from '../packages/cli/src/launcher/platform-provider-projection.js'
import { assertProviderSession } from '../packages/cli/src/launcher/platform-provider-result-validation.js'
import {
  clearTimelineIndexCacheForTests,
  estimateContextTextTokens,
  LocalMultiRuntimeHistoryCatalog,
  readCodexRolloutContextSources,
  readCodexRolloutTail,
} from '../packages/cli/src/local-history/index.js'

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

describe('Codex contextSources extraction, head+tail merging, bounding, and router/validation passthrough', () => {
  it('estimates tokens with CJK-aware heuristics matching trace-analytics', () => {
    expect(estimateContextTextTokens('')).toBe(0)
    expect(estimateContextTextTokens('   ')).toBe(0)
    expect(estimateContextTextTokens('abcd')).toBe(1)
    expect(estimateContextTextTokens('a'.repeat(400))).toBe(100)
    // 15 CJK chars -> ceil(15 / 1.5) = 10 tokens
    expect(estimateContextTextTokens('上下文检查器展示系统提示工具定义')).toBe(11)
    expect(estimateContextTextTokens('中文测试ab')).toBe(Math.ceil(4 / 1.5) + Math.ceil(2 / 4))
  })

  it('merges bounded head (256KB) and tail window on large rollouts across all 8 categories, deduplicates latest-wins, and bounds content', async () => {
    const root = await makeTempDir('cx-codex-ctx-large-')
    const sessionId = '01a27e3d-b149-7541-a0b1-900ae81ebd30'
    const rolloutPath = path.join(root, `sessions/2026/12/16/rollout-2026-12-16T17-45-02-${sessionId}.jsonl`)
    await mkdir(path.dirname(rolloutPath), { recursive: true })

    const longBaseInstructions = `You are Codex.\n${'Base instruction line.\n'.repeat(500)}`
    const initialAgentsMd =
      `# AGENTS.md instructions for /tmp/workspace\n\n<INSTRUCTIONS>\nInitial rules.\n</INSTRUCTIONS>`
    const updatedAgentsMd = `# AGENTS.md instructions for /tmp/workspace\n\n<INSTRUCTIONS>\n${
      'Global rule entry.\n'.repeat(600)
    }\n${'Project rule entry.\n'.repeat(800)}\n</INSTRUCTIONS>`
    const hostSkillsText = [
      '<skills_instructions>',
      '## Host skills',
      '### Skill roots',
      '- `r0` = `/Users/test/.codex/skills`',
      '### Available skills',
      '- imagegen: (file: r0/imagegen/SKILL.md)',
      '- openai-docs: (file: r0/openai-docs/SKILL.md)',
      '- skill-creator: (file: r0/skill-creator/SKILL.md)',
      '</skills_instructions>',
    ].join('\n')
    const deferredNamespacesText = [
      '<tools>',
      'Deferred tool namespaces:',
      '- goals: Tools in the goals namespace.',
      '- mcp__codex_app: Manage Codex desktop app.',
      '</tools>',
    ].join('\n')

    const lines: string[] = [
      // Head records (within first 256 KB)
      JSON.stringify({
        timestamp: '2026-12-16T17:45:02.000Z',
        type: 'session_meta',
        payload: {
          id: sessionId,
          cwd: '/tmp/workspace',
          base_instructions: { text: longBaseInstructions, provenance: 'built-in' },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-16T17:45:02.100Z',
        type: 'response_item',
        payload: {
          type: 'additional_tools',
          id: 'at_head',
          role: 'developer',
          tools: [
            {
              type: 'namespace',
              name: 'functions',
              description: 'Core workspace tools.',
              tools: [
                { type: 'custom', name: 'exec', description: 'Run a shell command.' },
                { type: 'custom', name: 'wait', description: 'Wait for a background process.' },
              ],
            },
            {
              type: 'namespace',
              name: 'mcp__cua_repl',
              description: 'Browser REPL tools.',
              tools: [{ type: 'custom', name: 'js', description: 'Evaluate JS.' }],
            },
          ],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-16T17:45:02.200Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: longBaseInstructions }],
          internal_chat_message_metadata_passthrough: {
            content_item_kinds: ['model.base_instructions'],
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-16T17:45:02.300Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'developer',
          content: [
            { type: 'input_text', text: '<app-context>\n# Codex desktop context\nUse markdown links.\n</app-context>' },
            { type: 'input_text', text: hostSkillsText },
            {
              type: 'input_text',
              text: '<permissions instructions>\n`sandbox_mode` is `danger-full-access`\n</permissions instructions>',
            },
            { type: 'input_text', text: deferredNamespacesText },
          ],
          internal_chat_message_metadata_passthrough: {
            content_item_kinds: [
              'generic.developer_instructions',
              'host_skills.instructions',
              'permissions.instructions',
              'tools.deferred_namespaces',
            ],
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-16T17:45:02.400Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: '<multi_agent_role>Primary coordinator</multi_agent_role>' }],
          internal_chat_message_metadata_passthrough: {
            content_item_kinds: ['multi_agent.role_instructions'],
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-16T17:45:02.500Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: '<multi_agent_mode>Standard mode</multi_agent_mode>' }],
          internal_chat_message_metadata_passthrough: {
            content_item_kinds: ['multi_agent.mode_instructions'],
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-16T17:45:02.600Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: initialAgentsMd },
            {
              type: 'input_text',
              text:
                '<environment_context><filesystem><workspace_roots><root>/tmp/workspace</root></workspace_roots></filesystem></environment_context>',
            },
          ],
          internal_chat_message_metadata_passthrough: {
            content_item_kinds: ['agents_md.instructions', 'environments.environment_context'],
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-16T17:45:02.700Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'developer',
          content: [
            {
              type: 'input_text',
              text:
                '<codex_apps_client_time_context><timezone>Asia/Shanghai</timezone><current_date>2026-12-16</current_date></codex_apps_client_time_context>',
            },
          ],
          internal_chat_message_metadata_passthrough: {
            content_item_kinds: ['additional_content.codex_apps_client_time_context'],
          },
        },
      }),
    ]

    // Add 8 middle turns (> 400 KB) so tail read with limit=2 will NOT reach byte 0.
    for (let i = 1; i <= 8; i += 1) {
      lines.push(
        JSON.stringify({
          timestamp: `2026-12-16T18:0${i}:00.000Z`,
          type: 'event_msg',
          payload: { type: 'task_started', turn_id: `turn-mid-${i}` },
        }),
        JSON.stringify({
          timestamp: `2026-12-16T18:0${i}:01.000Z`,
          type: 'event_msg',
          payload: {
            type: 'user_message',
            turn_id: `turn-mid-${i}`,
            message: `Middle turn ${i}: ${'M'.repeat(40_000)}`,
          },
        }),
        JSON.stringify({
          timestamp: `2026-12-16T18:0${i}:05.000Z`,
          type: 'event_msg',
          payload: { type: 'task_complete', turn_id: `turn-mid-${i}`, last_agent_message: `Done ${i}` },
        }),
      )
    }

    // Tail turns (included in limit=2 tail scan) with compaction, runtime context, heartbeat, and tool updates.
    const compactedReplacementHistory = [
      {
        type: 'additional_tools',
        id: 'at_compact',
        role: 'developer',
        tools: [
          {
            type: 'namespace',
            name: 'functions',
            description: 'Core workspace tools.',
            tools: [
              { type: 'custom', name: 'exec', description: 'Run shell command.' },
              { type: 'custom', name: 'wait', description: 'Wait on session.' },
            ],
          },
          {
            type: 'namespace',
            name: 'collaboration',
            description: 'Multi-agent coordination.',
            tools: [{ type: 'custom', name: 'spawn_agent', description: 'Spawn sub-agent.' }],
          },
        ],
      },
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: updatedAgentsMd },
          {
            type: 'input_text',
            text: '<environment_context><cwd>/tmp/workspace/v2</cwd></environment_context>',
          },
        ],
        internal_chat_message_metadata_passthrough: {
          content_item_kinds: ['agents_md.instructions', 'environments.environment_context'],
        },
      },
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'Screenshot attached' },
          // Large base64 image must NOT inflate estTokens like raw text
          { type: 'input_image', image_url: `data:image/png;base64,${'A'.repeat(400_000)}` },
        ],
        internal_chat_message_metadata_passthrough: {
          content_item_kinds: ['user.text', 'user.image'],
        },
      },
      {
        type: 'function_call_output',
        call_id: 'call_old',
        output: 'Tool output summary '.repeat(200),
      },
      {
        type: 'compaction',
        encrypted_content: 'E'.repeat(40_000),
      },
    ]

    lines.push(
      JSON.stringify({
        timestamp: '2026-12-16T19:00:00.000Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'turn-tail-1' },
      }),
      JSON.stringify({
        timestamp: '2026-12-16T19:00:01.000Z',
        type: 'compacted',
        payload: {
          window_number: 7,
          window_id: 'win_7',
          message: '',
          replacement_history: compactedReplacementHistory,
          retained_context: { user_messages: ['a', 'b'], payload: 'R'.repeat(12_000) },
          latest_token_usage_record: { turn_id: 'turn-tail-1', model: 'gpt-6.3-astra' },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-16T19:00:02.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'developer',
          content: [{
            type: 'input_text',
            text: '<heartbeat_instructions>Check status hourly.</heartbeat_instructions>',
          }],
          internal_chat_message_metadata_passthrough: {
            content_item_kinds: ['additional_content.heartbeat_instructions'],
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-16T19:00:03.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: '<command_sessions>old-session</command_sessions>' }],
          internal_chat_message_metadata_passthrough: { content_item_kinds: ['exec.command_sessions'] },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-16T19:00:04.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: '<command_sessions>none</command_sessions>' }],
          internal_chat_message_metadata_passthrough: { content_item_kinds: ['exec.command_sessions'] },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-16T19:00:05.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'developer',
          content: [{
            type: 'input_text',
            text: '<in-app-browser-context>Tab 1: localhost:3000</in-app-browser-context>',
          }],
          internal_chat_message_metadata_passthrough: { content_item_kinds: ['browser_tabs'] },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-16T19:00:06.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', turn_id: 'turn-tail-1', message: 'Tail turn 1' },
      }),
      JSON.stringify({
        timestamp: '2026-12-16T19:00:07.000Z',
        type: 'event_msg',
        payload: { type: 'task_complete', turn_id: 'turn-tail-1', last_agent_message: 'Tail reply 1' },
      }),
      JSON.stringify({
        timestamp: '2026-12-16T19:01:00.000Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'turn-tail-2' },
      }),
      JSON.stringify({
        timestamp: '2026-12-16T19:01:01.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', turn_id: 'turn-tail-2', message: 'Tail turn 2' },
      }),
      JSON.stringify({
        timestamp: '2026-12-16T19:01:02.000Z',
        type: 'event_msg',
        payload: { type: 'task_complete', turn_id: 'turn-tail-2', last_agent_message: 'Tail reply 2' },
      }),
    )

    await writeFile(rolloutPath, `${lines.join('\n')}\n`, 'utf8')

    const tail = await readCodexRolloutTail(rolloutPath, { limit: 2 })
    expect(tail.hasOlderTurns).toBe(true)
    expect(tail.turns).toHaveLength(2)
    expect(tail.contextSources).toBeDefined()
    const sources = tail.contextSources!
    expect(sources.length).toBeLessThanOrEqual(24)

    // Verify all 8 categories exist.
    const categories = new Set(sources.map(s => s.category))
    expect(categories).toEqual(
      new Set([
        'base-instructions',
        'agents-md',
        'developer-instructions',
        'skills',
        'tools',
        'environment',
        'runtime-context',
        'compacted-history',
      ]),
    )

    // Base instructions deduplicated between session_meta & model.base_instructions, and untruncated below 128,000 chars.
    const baseItems = sources.filter(s => s.category === 'base-instructions')
    expect(baseItems).toHaveLength(1)
    expect(baseItems[0]!.byteSize).toBe(Buffer.byteLength(longBaseInstructions, 'utf8'))
    expect(baseItems[0]!.content).toBe(longBaseInstructions)
    expect(baseItems[0]!.truncated).toBeUndefined()

    // AGENTS.md updated by compaction replacement_history (latest wins) and returned untruncated (~28 KB > 8,000 chars).
    const agentsMd = sources.find(s => s.id === 'agents-md')!
    expect(agentsMd.byteSize).toBe(Buffer.byteLength(updatedAgentsMd, 'utf8'))
    expect(agentsMd.detail).toBe('/tmp/workspace')
    expect(agentsMd.content?.length).toBeGreaterThan(25_000)
    expect(agentsMd.content).toBe(updatedAgentsMd)
    expect(agentsMd.truncated).toBeUndefined()

    // Host skills captured from head despite >400KB middle turns!
    const skills = sources.find(s => s.id === 'skills:host-skills')!
    expect(skills.count).toBe(3)
    expect(skills.itemNames).toEqual(['imagegen', 'openai-docs', 'skill-creator'])

    // Tool definitions reflect active post-compaction namespaces (functions + collaboration, NOT old mcp__cua_repl).
    const tools = sources.find(s => s.id === 'tools:additional-tools')!
    expect(tools.count).toBe(3)
    expect(tools.itemNames).toEqual(['functions.exec', 'functions.wait', 'collaboration.spawn_agent'])

    // Environment latest-wins from compacted replacement_history + client time from head.
    const envCtx = sources.find(s => s.id === 'environment:context')!
    expect(envCtx.detail).toBe('/tmp/workspace/v2')
    const clientTime = sources.find(s => s.id === 'environment:client-time')!
    expect(clientTime.detail).toBe('Asia/Shanghai · 2026-12-16')

    // Runtime context latest-wins for command_sessions + browser_tabs.
    const cmdSessions = sources.find(s => s.id === 'runtime-context:command-sessions')!
    expect(cmdSessions.detail).toBe('none')
    expect(cmdSessions.content).toContain('<command_sessions>none</command_sessions>')
    expect(sources.find(s => s.id === 'runtime-context:browser-tabs')?.content).toContain('localhost:3000')

    // Compacted history includes window number, role counts, retained_context bytes, and sane estTokens (<25k, not 100k+ from base64 image).
    const compacted = sources.find(s => s.id === 'compacted-history')!
    expect(compacted.label).toBe('Compacted History (Window #7)')
    expect(compacted.count).toBe(5)
    expect(compacted.detail).toContain('Window #7')
    expect(compacted.detail).toContain('retained_context')
    expect(compacted.content).toContain('retained_context:')
    expect(compacted.content).toContain('embedded images: 1')
    expect(compacted.estTokens).toBeLessThan(25_000)

    // Paginated older read omits contextSources cleanly.
    const older = await readCodexRolloutTail(rolloutPath, { limit: 2, beforeCursor: tail.nextBeforeCursor })
    expect(older.contextSources).toBeUndefined()
  })

  it('extracts fallback context sources on legacy Codex rollouts without content_item_kinds', async () => {
    const root = await makeTempDir('cx-codex-ctx-legacy-')
    const rolloutPath = path.join(root, 'rollout-legacy.jsonl')
    const lines = [
      JSON.stringify({
        type: 'session_meta',
        payload: { id: 'legacy-1', cwd: '/repo', base_instructions: 'Legacy system prompt.' },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: '# AGENTS.md instructions for /repo\nFollow rules.' },
            { type: 'input_text', text: '<environment_context><cwd>/repo</cwd></environment_context>' },
          ],
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Real user question' }],
        },
      }),
    ]
    await writeFile(rolloutPath, `${lines.join('\n')}\n`, 'utf8')

    const sources = await readCodexRolloutContextSources(rolloutPath)
    expect(sources.map(s => s.category)).toEqual(['base-instructions', 'agents-md', 'environment'])
    expect(sources[0]!.content).toBe('Legacy system prompt.')
    expect(sources[1]!.detail).toBe('/repo')
    expect(sources[2]!.detail).toBe('/repo')
  })

  it('preserves contextSources across catalog.read, router live enrichment/pagination, and provider validation/projection', async () => {
    const codexHome = await makeTempDir('cx-codex-ctx-catalog-')
    const sessionId = '01a29999-1111-7222-8333-444455556666'
    const rolloutPath = path.join(codexHome, `sessions/2026/12/20/rollout-2026-12-20T10-00-00-${sessionId}.jsonl`)
    await mkdir(path.dirname(rolloutPath), { recursive: true })

    await writeFile(
      rolloutPath,
      [
        JSON.stringify({
          timestamp: '2026-12-20T10:00:00.000Z',
          type: 'session_meta',
          payload: { id: sessionId, cwd: '/tmp/proj', base_instructions: { text: 'System prompt text.' } },
        }),
        JSON.stringify({
          timestamp: '2026-12-20T10:00:01.000Z',
          type: 'event_msg',
          payload: { type: 'task_started', turn_id: 't1' },
        }),
        JSON.stringify({
          timestamp: '2026-12-20T10:00:02.000Z',
          type: 'event_msg',
          payload: { type: 'user_message', turn_id: 't1', message: 'Hello' },
        }),
        JSON.stringify({
          timestamp: '2026-12-20T10:00:03.000Z',
          type: 'event_msg',
          payload: { type: 'task_complete', turn_id: 't1', last_agent_message: 'Hi!' },
        }),
      ].join('\n') + '\n',
      'utf8',
    )

    const catalog = new LocalMultiRuntimeHistoryCatalog({
      codexHome,
      cacheDirectory: path.join(codexHome, 'cache'),
    })
    const ref = { providerId: 'codex-local', remoteSessionId: sessionId }

    // 1. Direct catalog read attaches contextSources.
    const catalogRead = await catalog.read({ session: ref, limit: 10 })
    expect(catalogRead?.ok).toBe(true)
    if (catalogRead?.ok) {
      expect(catalogRead.value.contextSources?.map(s => s.id)).toEqual(['base-instructions'])
    }

    // 2. Router live read enriches live projection from local rollout AND preserves contextSources on live pagination.
    const liveProjection: CordisXSessionProjection = {
      contract: 'cordisx.platform-session/v1',
      schemaVersion: 1,
      ref,
      hostId: 'codex-local',
      runtime: 'codex',
      runtimeId: 'codex',
      model: { providerId: 'codex-local', modelId: 'gpt-6' },
      cwd: '/tmp/proj',
      state: 'active',
      turns: [
        { id: 't1', state: 'completed', items: [{ id: 'u1', kind: 'user-message', text: 'Hello' }] },
        { id: 't2', state: 'completed', items: [{ id: 'u2', kind: 'user-message', text: 'Second' }] },
      ],
    }
    const routerLive = await readTaskWithLocalHistoryFallback({
      localHistory: catalog,
      request: { session: ref },
      fleetWarm: true,
      liveRead: async () => ({ ok: true, value: liveProjection }),
    })
    expect(routerLive.ok).toBe(true)
    if (routerLive.ok) {
      expect(routerLive.value.contextSources?.map(s => s.id)).toEqual(['base-instructions'])
    }

    // 3. Router live in-memory pagination (no localHistory) preserves pre-existing contextSources.
    const sampleSources: readonly CordisXContextSourceItem[] = [
      {
        id: 'base-instructions',
        category: 'base-instructions',
        label: 'Base Instructions',
        byteSize: 120,
        estTokens: 30,
        content: 'System prompt',
      },
    ]
    const routerPaged = await readTaskWithLocalHistoryFallback({
      localHistory: undefined,
      request: { session: ref, limit: 1 },
      fleetWarm: true,
      liveRead: async () => ({ ok: true, value: { ...liveProjection, contextSources: sampleSources } }),
    })
    expect(routerPaged.ok).toBe(true)
    if (routerPaged.ok) {
      expect(routerPaged.value.turns).toHaveLength(1)
      expect(routerPaged.value.hasOlderTurns).toBe(true)
      expect(routerPaged.value.contextSources).toEqual(sampleSources)
    }

    // 4. Platform provider result validation & projection preserve valid contextSources and reject invalid ones.
    const validDetail = {
      ref: { providerId: 'ext-provider', remoteSessionId: 's1' },
      model: { providerId: 'ext-provider', modelId: 'm1' },
      state: 'active' as const,
      workspace: { workspaceHandle: 'ppw_test_1' },
      turns: [],
      contextSources: sampleSources,
    }
    expect(() => assertProviderSession(validDetail, 'ext-provider', true)).not.toThrow()
    expect(() =>
      assertProviderSession(
        {
          ...validDetail,
          contextSources: [{ ...sampleSources[0]!, category: 'invalid-category' }],
        },
        'ext-provider',
        true,
      )
    ).toThrow(/contextSources\[0\]\.category is invalid/)

    const projection = new PlatformProviderProjection(
      'ext-provider',
      { models: [] },
      { resolve: () => '/tmp/proj' } as never,
    )
    const projected = projection.detail(validDetail as never)
    expect(projected.contextSources).toEqual(sampleSources)

    catalog.close()
  })

  it('preserves >8k AGENTS.md and >64 Host Skills untruncated, caps content at 128k, and enforces 256k/512 validation bounds', async () => {
    const root = await makeTempDir('cx-codex-ctx-bounds-')
    const rolloutPath = path.join(root, 'rollout-bounds.jsonl')
    const mergedAgentsMd = `# AGENTS.md instructions for /repo\n\n<INSTRUCTIONS>\n${
      'Global AGENTS rule line.\n'.repeat(560)
    }\n${'Project AGENTS rule line.\n'.repeat(560)}</INSTRUCTIONS>`
    expect(mergedAgentsMd.length).toBeGreaterThan(27_000)
    expect(mergedAgentsMd.length).toBeLessThan(128_000)

    const oversizedBaseInstructions = `You are Codex.\n${'B'.repeat(130_000)}`
    const skillNames = Array.from({ length: 80 }, (_, idx) => `skill-${String(idx + 1).padStart(2, '0')}`)
    const hostSkillsText = [
      '<skills_instructions>',
      '## Host skills',
      '### Skill roots',
      '- `r0` = `/Users/test/.codex/skills`',
      '### Available skills',
      ...skillNames.map(name => `- ${name}: (file: r0/${name}/SKILL.md)`),
      '</skills_instructions>',
    ].join('\n')

    const lines = [
      JSON.stringify({
        type: 'session_meta',
        payload: { id: 'bounds-1', cwd: '/repo', base_instructions: { text: oversizedBaseInstructions } },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: mergedAgentsMd }],
          internal_chat_message_metadata_passthrough: { content_item_kinds: ['agents_md.instructions'] },
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: hostSkillsText }],
          internal_chat_message_metadata_passthrough: { content_item_kinds: ['host_skills.instructions'] },
        },
      }),
    ]
    await writeFile(rolloutPath, `${lines.join('\n')}\n`, 'utf8')

    const sources = await readCodexRolloutContextSources(rolloutPath)

    // ~28 KB merged AGENTS.md arrives completely untruncated.
    const agentsMd = sources.find(s => s.id === 'agents-md')!
    expect(agentsMd.content).toBe(mergedAgentsMd)
    expect(agentsMd.truncated).toBeUndefined()

    // >128k Base Instructions caps at 128,000 chars and sets truncated: true.
    const base = sources.find(s => s.id === 'base-instructions')!
    expect(base.byteSize).toBe(Buffer.byteLength(oversizedBaseInstructions, 'utf8'))
    expect(base.content?.length).toBe(128_000)
    expect(base.truncated).toBe(true)

    // 80 Host Skill names (>64) are all preserved without clipping.
    const skills = sources.find(s => s.id === 'skills:host-skills')!
    expect(skills.count).toBe(80)
    expect(skills.itemNames).toEqual(skillNames)
    expect(skills.truncated).toBeUndefined()

    // Provider result validation accepts up to 256,000 content chars and 512 itemNames, and rejects above.
    const baseDetail = {
      ref: { providerId: 'ext-provider', remoteSessionId: 's-bounds' },
      model: { providerId: 'ext-provider', modelId: 'm1' },
      state: 'active' as const,
      workspace: { workspaceHandle: 'ppw_bounds_1' },
      turns: [],
    }
    const maxItemNames = Array.from({ length: 512 }, (_, idx) => `item-${idx}`)
    const validItem: CordisXContextSourceItem = {
      id: 'agents-md',
      category: 'agents-md',
      label: 'AGENTS.md',
      byteSize: 256_000,
      estTokens: 64_000,
      content: 'x'.repeat(256_000),
      itemNames: maxItemNames,
    }
    expect(() => assertProviderSession({ ...baseDetail, contextSources: [validItem] }, 'ext-provider', true)).not
      .toThrow()
    expect(() =>
      assertProviderSession(
        { ...baseDetail, contextSources: [{ ...validItem, content: 'x'.repeat(256_001) }] },
        'ext-provider',
        true,
      )
    ).toThrow(/contextSources\[0\]\.content is invalid/)
    expect(() =>
      assertProviderSession(
        { ...baseDetail, contextSources: [{ ...validItem, itemNames: [...maxItemNames, 'item-512'] }] },
        'ext-provider',
        true,
      )
    ).toThrow(/contextSources\[0\]\.itemNames is invalid/)
  })
})
