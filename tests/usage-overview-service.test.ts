import type { IncomingMessage, ServerResponse } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  isGuestBlockedApiPath,
  LOCAL_OWNER_PRINCIPAL,
  type ManagerPrincipal,
} from '../packages/cli/src/cli/manager-auth-principal.js'
import { handleManagerWebUsageRoutes } from '../packages/cli/src/cli/manager-web-usage-routes.js'
import { LocalMultiRuntimeHistoryCatalog } from '../packages/cli/src/local-history/index.js'
import { UsageOverviewService } from '../packages/cli/src/local-history/usage-overview-service.js'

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

function jsonLines(records: readonly Record<string, unknown>[]): string {
  return `${records.map(item => JSON.stringify(item)).join('\n')}\n`
}

function makeMockResponse(): {
  readonly response: ServerResponse
  readonly status: () => number
  readonly body: () => unknown
} {
  let statusCode = 0
  let raw = ''
  const response = {
    writeHead(code: number) {
      statusCode = code
      return response
    },
    end(chunk?: string) {
      if (chunk) raw += chunk
      return response
    },
  } as unknown as ServerResponse
  return {
    response,
    status: () => statusCode,
    body: () => (raw ? JSON.parse(raw) : undefined),
  }
}

describe('UsageOverviewService multi-dimensional aggregation & deduplication', () => {
  it('aggregates Codex, Claude Code, Antigravity, and Aiden usage without double-counting archives, duplicates, or cache subsets', async () => {
    const root = await makeTempDir('cordisx-usage-overview-')
    const codexHome = path.join(root, '.codex')
    const claudeHome = path.join(root, '.claude')
    const agyHome = path.join(root, '.gemini', 'antigravity')
    const aidenHome = path.join(root, '.aiden')

    const nowIso = '2026-12-15T12:00:00.000Z'
    const nowMs = Date.parse(nowIso)

    // 1. Codex rollout (active + identical archive copy -> MUST NOT double-count!)
    const codexId = '11111111-2222-3333-4444-555555555555'
    const codexRolloutLines = jsonLines([
      {
        timestamp: '2026-12-14T10:00:00.000Z',
        type: 'session_meta',
        payload: { id: codexId, cwd: '/workspace/cordisx', model_provider: 'openai', source: 'cli' },
      },
      {
        timestamp: '2026-12-14T10:00:01.000Z',
        type: 'turn_context',
        payload: { model: 'gpt-5.4', cwd: '/workspace/cordisx' },
      },
      {
        timestamp: '2026-12-14T10:00:02.000Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'turn-1' },
      },
      {
        timestamp: '2026-12-14T10:00:03.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: 'Build usage overview' },
      },
      {
        timestamp: '2026-12-14T10:00:04.000Z',
        type: 'response_item',
        payload: { type: 'function_call', name: 'read_file' },
      },
      {
        timestamp: '2026-12-14T10:00:05.000Z',
        ordinal: 1,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 1000,
              cached_input_tokens: 600,
              cache_write_input_tokens: 0,
              output_tokens: 200,
              reasoning_output_tokens: 50,
              total_tokens: 1200,
            },
            last_token_usage: {
              input_tokens: 1000,
              cached_input_tokens: 600,
              cache_write_input_tokens: 0,
              output_tokens: 200,
              reasoning_output_tokens: 50,
              total_tokens: 1200,
            },
          },
        },
      },
      // Duplicate snapshot with identical total -> MUST be ignored!
      {
        timestamp: '2026-12-14T10:00:06.000Z',
        ordinal: 2,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 1000,
              cached_input_tokens: 600,
              cache_write_input_tokens: 0,
              output_tokens: 200,
              reasoning_output_tokens: 50,
              total_tokens: 1200,
            },
            last_token_usage: {
              input_tokens: 1000,
              cached_input_tokens: 600,
              cache_write_input_tokens: 0,
              output_tokens: 200,
              reasoning_output_tokens: 50,
              total_tokens: 1200,
            },
          },
        },
      },
      // Second turn on next day: delta = +500 input (400 cached), +100 output (20 reasoning)
      {
        timestamp: '2026-12-15T09:00:00.000Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'turn-2' },
      },
      {
        timestamp: '2026-12-15T09:00:05.000Z',
        ordinal: 3,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 1500,
              cached_input_tokens: 1000,
              cache_write_input_tokens: 0,
              output_tokens: 300,
              reasoning_output_tokens: 70,
              total_tokens: 1800,
            },
            last_token_usage: {
              input_tokens: 500,
              cached_input_tokens: 400,
              cache_write_input_tokens: 0,
              output_tokens: 100,
              reasoning_output_tokens: 20,
              total_tokens: 600,
            },
          },
        },
      },
    ])

    await mkdir(path.join(codexHome, 'sessions', '2026', '12', '14'), { recursive: true })
    await mkdir(path.join(codexHome, 'archived_sessions'), { recursive: true })
    await writeFile(
      path.join(codexHome, 'sessions', '2026', '12', '14', `rollout-2026-12-14-${codexId}.jsonl`),
      codexRolloutLines,
    )
    // Archive copy of the exact same session -> must be deduplicated!
    await writeFile(
      path.join(codexHome, 'archived_sessions', `rollout-2026-12-14-${codexId}.jsonl`),
      codexRolloutLines,
    )

    // Unsupported Codex fork (no subagent_history_start_ordinal) -> must contribute 0 tokens!
    const forkId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    await writeFile(
      path.join(codexHome, 'sessions', '2026', '12', '14', `rollout-2026-12-14-${forkId}.jsonl`),
      jsonLines([
        {
          timestamp: '2026-12-15T08:00:00.000Z',
          type: 'session_meta',
          payload: { id: forkId, forked_from_id: codexId, cwd: '/workspace/cordisx', source: 'subagent' },
        },
        {
          timestamp: '2026-12-15T08:00:05.000Z',
          ordinal: 1,
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 9999,
                cached_input_tokens: 0,
                cache_write_input_tokens: 0,
                output_tokens: 1,
                reasoning_output_tokens: 0,
                total_tokens: 10000,
              },
              last_token_usage: {
                input_tokens: 9999,
                cached_input_tokens: 0,
                cache_write_input_tokens: 0,
                output_tokens: 1,
                reasoning_output_tokens: 0,
                total_tokens: 10000,
              },
            },
          },
        },
      ]),
    )

    // 2. Claude Code transcript (duplicate message.id chunks -> MUST merge, not double-count!)
    const claudeProj = path.join(claudeHome, 'projects', 'workspace-alpha')
    await mkdir(claudeProj, { recursive: true })
    await writeFile(
      path.join(claudeProj, 'claude-sess-1.jsonl'),
      jsonLines([
        {
          type: 'user',
          uuid: 'u1',
          cwd: '/workspace/alpha',
          timestamp: '2026-12-15T10:00:00.000Z',
          message: { role: 'user', content: 'Refactor auth middleware' },
        },
        {
          type: 'assistant',
          uuid: 'a1-part1',
          cwd: '/workspace/alpha',
          timestamp: '2026-12-15T10:00:05.000Z',
          message: {
            id: 'msg-shared-1',
            model: 'claude-sonnet-4-6',
            content: [{ type: 'tool_use', id: 'tu1', name: 'Read', input: {} }],
            usage: {
              input_tokens: 200,
              cache_read_input_tokens: 800,
              cache_creation_input_tokens: 0,
              output_tokens: 150,
            },
          },
        },
        // Same message.id repeated for second content block with updated output_tokens -> max merged!
        {
          type: 'assistant',
          uuid: 'a1-part2',
          cwd: '/workspace/alpha',
          timestamp: '2026-12-15T10:00:08.000Z',
          message: {
            id: 'msg-shared-1',
            model: 'claude-sonnet-4-6',
            content: [{ type: 'text', text: 'Done!' }],
            usage: {
              input_tokens: 200,
              cache_read_input_tokens: 800,
              cache_creation_input_tokens: 0,
              output_tokens: 400,
            },
          },
        },
        // Sidechain record -> must be ignored!
        {
          type: 'assistant',
          isSidechain: true,
          uuid: 'a-side',
          timestamp: '2026-12-15T10:00:09.000Z',
          message: {
            id: 'msg-side',
            model: 'claude-sonnet-4-6',
            content: [{ type: 'text', text: 'ignored' }],
            usage: { input_tokens: 5000, output_tokens: 5000 },
          },
        },
      ]),
    )

    // 3. Antigravity transcript
    const agyLogDir = path.join(agyHome, 'brain', 'agy-conv-1', '.system_generated', 'logs')
    await mkdir(agyLogDir, { recursive: true })
    await writeFile(
      path.join(agyLogDir, 'transcript.jsonl'),
      jsonLines([
        {
          type: 'USER_INPUT',
          timestamp: '2026-12-15T11:00:00.000Z',
          content: 'Inspect CSS layout',
        },
        {
          type: 'PLANNER_RESPONSE',
          timestamp: '2026-12-15T11:00:10.000Z',
          model: 'gemini-2.5-pro',
          usage: {
            input_tokens: 300,
            cache_read_tokens: 700,
            output_tokens: 250,
            reasoning_tokens: 80,
          },
          tool_calls: [{ name: 'read_file' }, { name: 'edit_file' }],
          content: 'Updated layout.',
        },
      ]),
    )

    // 4. Aiden prompts.json
    const aidenSessionId = 'a1b2c3d4e5f607080910111213141516'
    const aidenLogDir = path.join(aidenHome, 'log', aidenSessionId)
    await mkdir(aidenLogDir, { recursive: true })
    await writeFile(path.join(aidenLogDir, 'agent.log'), '[cwd:/workspace/cordisx] started\n')
    await writeFile(
      path.join(aidenLogDir, 'prompts.json'),
      JSON.stringify([
        {
          model_name: 'aiden-pro',
          // Group-level usage must NOT be double-counted when message-level usage is present!
          usage: { input_tokens: 99999, output_tokens: 99999 },
          prompts: [
            { role: 'human', id: 'h1', content: 'Run tests', timestamp: '2026-12-15T11:30:00.000Z' },
            {
              role: 'ai',
              id: 'ai1',
              content: 'All green',
              timestamp: '2026-12-15T11:30:10.000Z',
              usage: { input_tokens: 500, cached_input_tokens: 100, output_tokens: 150 },
              tool_calls: [{ name: 'bash' }],
            },
          ],
        },
      ]),
    )

    const catalog = new LocalMultiRuntimeHistoryCatalog({
      codexHome,
      claudeHome,
      antigravityHome: agyHome,
      aidenHome,
      prewarm: false,
      now: () => nowMs,
    })
    const service = new UsageOverviewService({
      localHistory: catalog,
      codexHome,
      now: () => nowMs,
      responseTtlMs: 60_000,
    })

    try {
      const overview = await service.getOverview({ range: '7d' })

      // Expected totals:
      // Codex: input=1500 (cached=1000), output=300 (reasoning=70), turns=2, tools=1
      // Claude: input=200+800=1000 (cached=800), output=400, turns=1, tools=1
      // AGY: input=300+700=1000 (cached=700), output=250 (reasoning=80), turns=1, tools=2
      // Aiden: input=500 (cached=100), output=150, turns=1, tools=1
      // Total: input=4000, cached=2600, output=1100, reasoning=150, total=5100, sessions=4, turns=5, tools=5
      expect(overview.range).toBe('7d')
      expect(overview.summary.inputTokens).toBe(4000)
      expect(overview.summary.cachedInputTokens).toBe(2600)
      expect(overview.summary.outputTokens).toBe(1100)
      expect(overview.summary.reasoningTokens).toBe(150)
      expect(overview.summary.totalTokens).toBe(5100)
      expect(overview.summary.cacheHitRate).toBeCloseTo(2600 / 4000, 6)
      expect(overview.summary.sessionCount).toBe(4)
      expect(overview.summary.turnCount).toBe(5)
      expect(overview.summary.toolCallCount).toBe(5)
      expect(overview.summary.avgTokensPerTurn).toBe(1020)

      // Multi-dimensional breakdowns sorted descending by totalTokens
      expect(overview.byModel.map(m => [m.model, m.totalTokens])).toEqual([
        ['gpt-5.4', 1800],
        ['claude-sonnet-4-6', 1400],
        ['gemini-2.5-pro', 1250],
        ['aiden-pro', 650],
      ])
      // Official cost estimation: known public models priced truthfully; unknown internal model returns null
      expect(overview.byModel[0]?.officialCost?.currency).toBe('USD')
      expect(overview.byModel[0]?.officialCost?.coverage).toBe('full')
      expect(overview.byModel[1]?.officialCost?.currency).toBe('USD')
      expect(overview.byModel[2]?.officialCost?.currency).toBe('USD')
      expect(overview.byModel[3]?.officialCost).toBeNull()
      expect(overview.summary.officialCost?.currency).toBe('USD')
      expect(overview.summary.officialCost?.coverage).toBe('partial')
      expect(overview.summary.officialCost?.unpricedTokens).toBe(650)
      expect(overview.summary.platformCost).toBeNull()
      expect(overview.byProvider.map(p => [p.providerId, p.totalTokens])).toEqual([
        ['openai', 1800],
        ['claude-code-local', 1400],
        ['agy-local', 1250],
        ['acp-aiden', 650],
      ])
      // Codex + Aiden share /workspace/cordisx -> aggregated into cordisx = 1800 + 650 = 2450!
      expect(overview.byProject[0]?.project).toBe('cordisx')
      expect(overview.byProject[0]?.totalTokens).toBe(2450)
      expect(overview.byProject[0]?.sessions).toBe(2)

      // Top sessions
      expect(overview.topSessions).toHaveLength(4)
      expect(overview.topSessions[0]?.sessionId).toBe(codexId)
      expect(overview.topSessions[0]?.totalTokens).toBe(1800)

      // Daily buckets: 2026-12-14 has Codex turn-1 (1200); 2026-12-15 has Codex turn-2 (600) + Claude (1400) + AGY (1250) + Aiden (650) = 3900
      const dec14 = overview.byDay.find(d => d.date === '2026-12-14')
      const dec15 = overview.byDay.find(d => d.date === '2026-12-15')
      expect(dec14?.totalTokens).toBe(1200)
      expect(dec15?.totalTokens).toBe(3900)

      // 24h range excludes Codex turn-1 from 2026-12-14T10:00Z (26h before nowMs) while keeping 2026-12-15 turns!
      const last24h = await service.getOverview({ range: '24h' })
      expect(last24h.summary.totalTokens).toBe(3900)

      // Cross-filtering by providerId keeps all availableFilters intact
      const claudeOnly = await service.getOverview({ range: '7d', providerId: 'claude-code-local' })
      expect(claudeOnly.summary.totalTokens).toBe(1400)
      expect(claudeOnly.summary.sessionCount).toBe(1)
      expect(claudeOnly.availableFilters.providers).toHaveLength(4)
      expect(claudeOnly.availableFilters.models).toHaveLength(4)

      // Cross-filtering by model
      const agyModel = await service.getOverview({ range: '7d', model: 'gemini-2.5-pro' })
      expect(agyModel.summary.totalTokens).toBe(1250)
      expect(agyModel.byProvider).toHaveLength(1)

      // Timezone-aware daily bucketing (e.g. UTC+8 -> tzOffsetMinutes = -480):
      // Codex turn-1 is at 2026-12-14T10:00Z (= 2026-12-14 18:00 CST) -> 2026-12-14
      // Add a session at 2026-12-13T22:35Z (= 2026-12-14 06:35 CST) -> buckets on 2026-12-13 in UTC, 2026-12-14 in UTC+8!
      const cstId = '22222222-3333-4444-5555-666666666666'
      await writeFile(
        path.join(codexHome, 'sessions', '2026', '12', '14', `rollout-2026-12-14T06-35-04-${cstId}.jsonl`),
        jsonLines([
          {
            timestamp: '2026-12-13T22:35:04.000Z',
            type: 'session_meta',
            payload: { id: cstId, cwd: '/workspace/cordisx', model_provider: 'fm-aiden', source: 'cli' },
          },
          {
            timestamp: '2026-12-13T22:35:05.000Z',
            type: 'turn_context',
            payload: { model: 'fm-de2e6585b57af6e4463ecf59/aiden/aiden-local-fakemodel-admin/gpt-6.1-terra' },
          },
          {
            timestamp: '2026-12-13T22:35:22.000Z',
            type: 'event_msg',
            payload: {
              type: 'token_count',
              info: {
                total_token_usage: {
                  input_tokens: 1000,
                  cached_input_tokens: 400,
                  cache_write_input_tokens: 0,
                  output_tokens: 200,
                  reasoning_output_tokens: 40,
                  total_tokens: 1200,
                },
                last_token_usage: {
                  input_tokens: 1000,
                  cached_input_tokens: 400,
                  cache_write_input_tokens: 0,
                  output_tokens: 200,
                  reasoning_output_tokens: 40,
                  total_tokens: 1200,
                },
              },
            },
          },
        ]),
      )
      const utcView = await service.getOverview({ range: '7d', refresh: true, tzOffsetMinutes: 0 })
      expect(utcView.byDay.find(d => d.date === '2026-12-13')?.totalTokens).toBe(1200)
      expect(utcView.byDay.find(d => d.date === '2026-12-14')?.totalTokens).toBe(1200)

      const cstView = await service.getOverview({ range: '7d', tzOffsetMinutes: -480 })
      expect(cstView.byDay.find(d => d.date === '2026-12-13')?.totalTokens).toBe(0)
      expect(cstView.byDay.find(d => d.date === '2026-12-14')?.totalTokens).toBe(2400)
    } finally {
      service.close()
      catalog.close()
    }
  })

  it('enforces auth, guest blocking, method, and query validation in handleManagerWebUsageRoutes', async () => {
    expect(isGuestBlockedApiPath('/api/usage/overview')).toBe(true)
    expect(isGuestBlockedApiPath('/api/usage/anything')).toBe(true)

    const root = await makeTempDir('cordisx-usage-http-')
    const service = new UsageOverviewService({
      codexHome: path.join(root, '.codex'),
      now: () => Date.parse('2026-12-15T12:00:00.000Z'),
    })
    const guestPrincipal: ManagerPrincipal = {
      kind: 'guest',
      shareId: 'share-1',
      role: 'viewer',
      scope: { kind: 'session', providerId: 'openai', remoteSessionId: 's1', allowLiveStream: false },
    }

    try {
      // Guest blocked -> 403
      const guestRes = makeMockResponse()
      const guestHandled = await handleManagerWebUsageRoutes({
        request: { method: 'GET' } as IncomingMessage,
        response: guestRes.response,
        url: new URL('http://127.0.0.1/api/usage/overview?range=7d'),
        principal: guestPrincipal,
        usageOverview: service,
        activeSession: () => true,
        revoked: () => {},
      })
      expect(guestHandled).toBe(true)
      expect(guestRes.status()).toBe(403)

      // Non-GET rejected -> 405
      const postRes = makeMockResponse()
      await handleManagerWebUsageRoutes({
        request: { method: 'POST' } as IncomingMessage,
        response: postRes.response,
        url: new URL('http://127.0.0.1/api/usage/overview'),
        principal: LOCAL_OWNER_PRINCIPAL,
        usageOverview: service,
        activeSession: () => true,
        revoked: () => {},
      })
      expect(postRes.status()).toBe(405)

      // Invalid range rejected -> 400
      const badRangeRes = makeMockResponse()
      await handleManagerWebUsageRoutes({
        request: { method: 'GET' } as IncomingMessage,
        response: badRangeRes.response,
        url: new URL('http://127.0.0.1/api/usage/overview?range=999d'),
        principal: LOCAL_OWNER_PRINCIPAL,
        usageOverview: service,
        activeSession: () => true,
        revoked: () => {},
      })
      expect(badRangeRes.status()).toBe(400)

      // Invalid tzOffsetMinutes rejected -> 400
      const badTzRes = makeMockResponse()
      await handleManagerWebUsageRoutes({
        request: { method: 'GET' } as IncomingMessage,
        response: badTzRes.response,
        url: new URL('http://127.0.0.1/api/usage/overview?range=7d&tzOffsetMinutes=9999'),
        principal: LOCAL_OWNER_PRINCIPAL,
        usageOverview: service,
        activeSession: () => true,
        revoked: () => {},
      })
      expect(badTzRes.status()).toBe(400)

      // Valid GET for owner -> 200 JSON
      const okRes = makeMockResponse()
      await handleManagerWebUsageRoutes({
        request: { method: 'GET' } as IncomingMessage,
        response: okRes.response,
        url: new URL('http://127.0.0.1/api/usage/overview?range=30d&tzOffsetMinutes=-480&refresh=1'),
        principal: LOCAL_OWNER_PRINCIPAL,
        usageOverview: service,
        activeSession: () => true,
        revoked: () => {},
      })
      expect(okRes.status()).toBe(200)
      expect((okRes.body() as { range: string; summary: { totalTokens: number } }).range).toBe('30d')
      expect((okRes.body() as { range: string; summary: { totalTokens: number } }).summary.totalTokens).toBe(0)
    } finally {
      service.close()
    }
  })
})
