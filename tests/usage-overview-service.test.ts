import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  isGuestBlockedApiPath,
  LOCAL_OWNER_PRINCIPAL,
  type ManagerPrincipal,
} from '../packages/cli/src/cli/manager-auth-principal.js'
import { handleManagerWebUsageRoutes } from '../packages/cli/src/cli/manager-web-usage-routes.js'
import {
  LocalMultiRuntimeHistoryCatalog,
  lookupOfficialModelPricing,
  PlatformPricingRegistry,
} from '../packages/cli/src/local-history/index.js'
import { UsageOverviewService } from '../packages/cli/src/local-history/usage-overview-service.js'
import { createDefaultHomeConfig, parseHomeConfig } from '../packages/cli/src/config/home-config.js'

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

  it('computes exact official public API costs and applies extensible platform pricing rules (explicit rates, multipliers, config & file overrides, registry)', async () => {
    // Official catalog matches canonical & dated slugs truthfully, and returns null for unknown internal models
    expect(lookupOfficialModelPricing('gpt-5.4')?.inputPerMillion).toBe(2.5)
    expect(lookupOfficialModelPricing('claude-sonnet-4-6')?.outputPerMillion).toBe(15)
    expect(lookupOfficialModelPricing('gemini-2.5-pro')?.cachedInputPerMillion).toBe(0.125)
    expect(lookupOfficialModelPricing('fm-de2e6585b57af6e4463ecf59/aiden/aiden-local-fakemodel-admin/gpt-6.1-terra'))
      .toBeUndefined()

    // HomeConfig parses usagePricing strictly
    const parsedConfig = parseHomeConfig({
      ...createDefaultHomeConfig(),
      usagePricing: [
        {
          id: 'fm-terra',
          label: 'Internal Gateway Terra',
          providerId: 'fm-aiden',
          modelPattern: 'gpt-6.1-*',
          currency: 'CNY',
          inputPerMillion: 10,
          cachedInputPerMillion: 2,
          outputPerMillion: 30,
        },
      ],
    })
    expect(parsedConfig.usagePricing).toHaveLength(1)

    const root = await makeTempDir('cordisx-usage-pricing-')
    const codexHome = path.join(root, '.codex')
    const homeDir = path.join(root, '.cordisx')
    const nowMs = Date.parse('2026-12-15T12:00:00.000Z')
    await mkdir(path.join(codexHome, 'sessions', '2026', '12', '15'), { recursive: true })
    await mkdir(homeDir, { recursive: true })

    // Session 1: OpenAI gpt-5.4 — 2M input (1M cached + 1M uncached), 1M output
    // Official USD: 1 * $2.50 + 1 * $0.25 + 1 * $15.00 = $17.75
    const s1 = '33333333-4444-5555-6666-777777777777'
    await writeFile(
      path.join(codexHome, 'sessions', '2026', '12', '15', `rollout-2026-12-15-${s1}.jsonl`),
      jsonLines([
        {
          timestamp: '2026-12-15T09:00:00.000Z',
          type: 'session_meta',
          payload: { id: s1, cwd: '/workspace/cordisx', model_provider: 'openai', source: 'cli' },
        },
        {
          timestamp: '2026-12-15T09:00:01.000Z',
          type: 'turn_context',
          payload: { model: 'gpt-5.4', cwd: '/workspace/cordisx' },
        },
        {
          timestamp: '2026-12-15T09:00:10.000Z',
          ordinal: 1,
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 2_000_000,
                cached_input_tokens: 1_000_000,
                cache_write_input_tokens: 0,
                output_tokens: 1_000_000,
                reasoning_output_tokens: 0,
                total_tokens: 3_000_000,
              },
              last_token_usage: {
                input_tokens: 2_000_000,
                cached_input_tokens: 1_000_000,
                cache_write_input_tokens: 0,
                output_tokens: 1_000_000,
                reasoning_output_tokens: 0,
                total_tokens: 3_000_000,
              },
            },
          },
        },
      ]),
    )

    // Session 2: Internal FakeModel gpt-6.1-terra — 1.5M input (0.5M cached + 1M uncached), 0.5M output
    // Official USD: null (unpriced); Platform CNY via usage-pricing.json: 1 * ¥10 + 0.5 * ¥2 + 0.5 * ¥30 = ¥26.00
    const s2 = '44444444-5555-6666-7777-888888888888'
    const rawTerra = 'fm-de2e6585b57af6e4463ecf59/aiden/aiden-local-fakemodel-admin/gpt-6.1-terra'
    await writeFile(
      path.join(codexHome, 'sessions', '2026', '12', '15', `rollout-2026-12-15-${s2}.jsonl`),
      jsonLines([
        {
          timestamp: '2026-12-15T10:00:00.000Z',
          type: 'session_meta',
          payload: { id: s2, cwd: '/workspace/cordisx', model_provider: 'fm-aiden', source: 'cli' },
        },
        {
          timestamp: '2026-12-15T10:00:01.000Z',
          type: 'turn_context',
          payload: { model: rawTerra, cwd: '/workspace/cordisx' },
        },
        {
          timestamp: '2026-12-15T10:00:10.000Z',
          ordinal: 1,
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 1_500_000,
                cached_input_tokens: 500_000,
                cache_write_input_tokens: 0,
                output_tokens: 500_000,
                reasoning_output_tokens: 0,
                total_tokens: 2_000_000,
              },
              last_token_usage: {
                input_tokens: 1_500_000,
                cached_input_tokens: 500_000,
                cache_write_input_tokens: 0,
                output_tokens: 500_000,
                reasoning_output_tokens: 0,
                total_tokens: 2_000_000,
              },
            },
          },
        },
      ]),
    )

    // Write custom platform pricing in $CORDISX_HOME/usage-pricing.json
    await writeFile(
      path.join(homeDir, 'usage-pricing.json'),
      JSON.stringify({
        rules: [
          {
            id: 'fm-terra-cny',
            label: 'Aiden Gateway',
            providerId: 'fm-aiden',
            modelPattern: 'gpt-6.1-*',
            currency: 'CNY',
            inputPerMillion: 10,
            cachedInputPerMillion: 2,
            outputPerMillion: 30,
          },
        ],
      }),
    )

    // Also test programmatic multiplier override via PlatformPricingRegistry (50% discount on openai gpt-5.*)
    const registry = new PlatformPricingRegistry()
    registry.register('discount-provider', [
      {
        id: 'openai-half',
        label: 'Enterprise 50% Discount',
        providerId: 'openai',
        modelPattern: 'gpt-5.*',
        multiplier: 0.5,
      },
    ])

    const service = new UsageOverviewService({
      codexHome,
      homeDir,
      pricingRegistry: registry,
      now: () => nowMs,
      responseTtlMs: 0,
    })

    try {
      const overview = await service.getOverview({ range: '7d' })
      const gptRow = overview.byModel.find(m => m.model === 'gpt-5.4')
      const terraRow = overview.byModel.find(m => m.model === rawTerra)

      expect(gptRow?.canonicalModel).toBe('gpt-5.4')
      expect(gptRow?.officialCost?.amount).toBeCloseTo(17.75, 6)
      expect(gptRow?.officialCost?.currency).toBe('USD')
      expect(gptRow?.officialCost?.coverage).toBe('full')
      expect(gptRow?.platformCost?.amount).toBeCloseTo(8.875, 6)
      expect(gptRow?.platformCost?.currency).toBe('USD')
      expect(gptRow?.platformCost?.rate?.multiplier).toBe(0.5)

      expect(terraRow?.canonicalModel).toBe('gpt-6.1-terra')
      expect(terraRow?.officialCost).toBeNull()
      expect(terraRow?.platformCost?.amount).toBeCloseTo(26, 6)
      expect(terraRow?.platformCost?.currency).toBe('CNY')
      expect(terraRow?.platformCost?.coverage).toBe('full')

      // Summary official cost includes gpt-5.4 ($17.75) and marks partial because gpt-6.1-terra is unpriced
      expect(overview.summary.officialCost?.amount).toBeCloseTo(17.75, 6)
      expect(overview.summary.officialCost?.coverage).toBe('partial')
      // Summary platform cost mixes USD ($8.875) + CNY (¥26) -> returns null instead of silently summing mismatched currencies!
      expect(overview.summary.platformCost).toBeNull()

      // Filtering to fm-aiden alone gives clean single-currency CNY summary platformCost
      const fmOnly = await service.getOverview({ range: '7d', providerId: 'fm-aiden' })
      expect(fmOnly.summary.officialCost).toBeNull()
      expect(fmOnly.summary.platformCost?.currency).toBe('CNY')
      expect(fmOnly.summary.platformCost?.amount).toBeCloseTo(26, 6)
    } finally {
      service.close()
    }
  })

  it('expands official catalog (Doubao, Qwen, Kimi, GLM, Gemini 3) and supports GET/PUT /api/usage/pricing overrides with immediate effect', async () => {
    expect(isGuestBlockedApiPath('/api/usage/pricing')).toBe(true)

    // Expanded public API catalog coverage
    expect(lookupOfficialModelPricing('doubao-seed-1-6')?.inputPerMillion).toBe(0.11)
    expect(lookupOfficialModelPricing('doubao-1-5-thinking-pro')?.outputPerMillion).toBe(2.2)
    expect(lookupOfficialModelPricing('doubao-1-5-pro')?.inputPerMillion).toBe(0.11)
    expect(lookupOfficialModelPricing('doubao-pro-32k')?.outputPerMillion).toBe(0.28)
    expect(lookupOfficialModelPricing('qwen3-max')?.inputPerMillion).toBe(1.2)
    expect(lookupOfficialModelPricing('qwen3-coder')?.outputPerMillion).toBe(5)
    expect(lookupOfficialModelPricing('qwen-max')?.inputPerMillion).toBe(1.6)
    expect(lookupOfficialModelPricing('qwen-plus')?.outputPerMillion).toBe(1.2)
    expect(lookupOfficialModelPricing('qwen-turbo')?.inputPerMillion).toBe(0.05)
    expect(lookupOfficialModelPricing('qwq-plus')?.outputPerMillion).toBe(1.2)
    expect(lookupOfficialModelPricing('kimi-k2')?.inputPerMillion).toBe(0.6)
    expect(lookupOfficialModelPricing('moonshot-v1-128k')?.outputPerMillion).toBe(5)
    expect(lookupOfficialModelPricing('moonshot-v1-32k')?.inputPerMillion).toBe(1)
    expect(lookupOfficialModelPricing('moonshot-v1-8k')?.inputPerMillion).toBe(0.2)
    expect(lookupOfficialModelPricing('glm-4.5')?.outputPerMillion).toBe(2.2)
    expect(lookupOfficialModelPricing('glm-4-plus')?.inputPerMillion).toBe(0.7)
    expect(lookupOfficialModelPricing('glm-4-air')?.inputPerMillion).toBe(0.14)
    expect(lookupOfficialModelPricing('glm-4-flash')?.outputPerMillion).toBe(0.014)
    expect(lookupOfficialModelPricing('gemini-3-pro')?.inputPerMillion).toBe(2)
    expect(lookupOfficialModelPricing('gemini-3-flash')?.outputPerMillion).toBe(3)

    // Custom official overrides (alias + custom rate) take precedence while unconfigured internal models remain unpriced
    expect(lookupOfficialModelPricing('gpt-6.1-sol')).toBeUndefined()
    const aliased = lookupOfficialModelPricing('gpt-6.1-sol', [
      { id: 'o1', modelPattern: 'gpt-6.1-sol', mode: 'alias', aliasCatalogId: 'openai-gpt-5.4' },
    ])
    expect(aliased?.inputPerMillion).toBe(2.5)
    expect(aliased?.outputPerMillion).toBe(15)

    const customRate = lookupOfficialModelPricing('gemini-4-neon', [
      {
        id: 'o2',
        modelPattern: 'gemini-4-*',
        mode: 'custom',
        currency: 'USD',
        inputPerMillion: 1.5,
        cachedInputPerMillion: 0.15,
        outputPerMillion: 9,
      },
    ])
    expect(customRate?.inputPerMillion).toBe(1.5)
    expect(customRate?.outputPerMillion).toBe(9)

    // End-to-end GET/PUT /api/usage/pricing persistence + immediate cache invalidation
    const root = await makeTempDir('cordisx-usage-pricing-api-')
    const codexHome = path.join(root, '.codex')
    const homeDir = path.join(root, '.cordisx')
    const nowMs = Date.parse('2026-12-15T12:00:00.000Z')
    await mkdir(path.join(codexHome, 'sessions', '2026', '12', '15'), { recursive: true })
    await mkdir(homeDir, { recursive: true })

    const s1 = '55555555-6666-7777-8888-999999999999'
    const rawSol = 'fm-aiden::fm-1dfff787aee618c2e446c911/aiden/aiden-fengzili-4188/gpt-6.1-sol'
    await writeFile(
      path.join(codexHome, 'sessions', '2026', '12', '15', `rollout-2026-12-15-${s1}.jsonl`),
      jsonLines([
        {
          timestamp: '2026-12-15T10:00:00.000Z',
          type: 'session_meta',
          payload: { id: s1, cwd: '/workspace/cordisx', model_provider: 'fm-aiden', source: 'cli' },
        },
        {
          timestamp: '2026-12-15T10:00:01.000Z',
          type: 'turn_context',
          payload: { model: rawSol, cwd: '/workspace/cordisx' },
        },
        {
          timestamp: '2026-12-15T10:00:10.000Z',
          ordinal: 1,
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 1_000_000,
                cached_input_tokens: 0,
                cache_write_input_tokens: 0,
                output_tokens: 1_000_000,
                reasoning_output_tokens: 0,
                total_tokens: 2_000_000,
              },
              last_token_usage: {
                input_tokens: 1_000_000,
                cached_input_tokens: 0,
                cache_write_input_tokens: 0,
                output_tokens: 1_000_000,
                reasoning_output_tokens: 0,
                total_tokens: 2_000_000,
              },
            },
          },
        },
      ]),
    )

    const service = new UsageOverviewService({
      codexHome,
      homeDir,
      now: () => nowMs,
      responseTtlMs: 60_000,
    })

    const makeJsonPut = (payload: unknown): IncomingMessage => {
      const stream = Readable.from([JSON.stringify(payload)]) as unknown as IncomingMessage
      stream.method = 'PUT'
      return stream
    }

    const memberPrincipal: ManagerPrincipal = {
      kind: 'member',
      accountId: 'member-1',
      role: 'member',
      displayName: 'Member',
    }

    try {
      // Initially gpt-6.1-sol has no official price (cached in responseCache)
      const before = await service.getOverview({ range: '7d' })
      expect(before.summary.officialCost).toBeNull()

      // Member can GET /api/usage/pricing (read-only), cannot PUT (403 ADMIN_REQUIRED)
      const memberGet = makeMockResponse()
      await handleManagerWebUsageRoutes({
        request: { method: 'GET' } as IncomingMessage,
        response: memberGet.response,
        url: new URL('http://127.0.0.1/api/usage/pricing'),
        principal: memberPrincipal,
        usageOverview: service,
        activeSession: () => true,
        revoked: () => {},
      })
      expect(memberGet.status()).toBe(200)
      expect((memberGet.body() as { canEdit: boolean; officialCatalog: unknown[] }).canEdit).toBe(false)
      expect((memberGet.body() as { officialCatalog: unknown[] }).officialCatalog.length).toBeGreaterThanOrEqual(40)

      const memberPut = makeMockResponse()
      await handleManagerWebUsageRoutes({
        request: makeJsonPut({ officialOverrides: [], platformRules: [] }),
        response: memberPut.response,
        url: new URL('http://127.0.0.1/api/usage/pricing'),
        principal: memberPrincipal,
        usageOverview: service,
        activeSession: () => true,
        revoked: () => {},
      })
      expect(memberPut.status()).toBe(403)

      // Admin PUT invalid payload -> 400
      const badPut = makeMockResponse()
      await handleManagerWebUsageRoutes({
        request: makeJsonPut({
          officialOverrides: [{ id: 'bad', modelPattern: 'x', mode: 'alias' }],
          platformRules: [],
        }),
        response: badPut.response,
        url: new URL('http://127.0.0.1/api/usage/pricing'),
        principal: LOCAL_OWNER_PRINCIPAL,
        usageOverview: service,
        activeSession: () => true,
        revoked: () => {},
      })
      expect(badPut.status()).toBe(400)

      // Admin PUT valid alias override + platform multiplier -> persists to config.json and invalidates overview cache immediately!
      const okPut = makeMockResponse()
      await handleManagerWebUsageRoutes({
        request: makeJsonPut({
          officialOverrides: [
            { id: 'sol-alias', modelPattern: 'gpt-6.1-sol', mode: 'alias', aliasCatalogId: 'openai-gpt-5.4' },
          ],
          platformRules: [
            { id: 'sol-half', label: 'Aiden 50%', providerId: 'fm-aiden', modelPattern: 'gpt-6.1-*', multiplier: 0.5 },
          ],
        }),
        response: okPut.response,
        url: new URL('http://127.0.0.1/api/usage/pricing'),
        principal: LOCAL_OWNER_PRINCIPAL,
        usageOverview: service,
        activeSession: () => true,
        revoked: () => {},
      })
      expect(okPut.status()).toBe(200)

      // Persisted cleanly in HomeConfig config.json
      const persisted = parseHomeConfig(JSON.parse(await readFile(path.join(homeDir, 'config.json'), 'utf8')))
      expect(persisted.usagePricing).toBeDefined()

      // Immediately visible on getOverview without needing refresh=true:
      // 1M input @ $2.50 + 1M output @ $15.00 = $17.50 official; 50% multiplier = $8.75 platform!
      const after = await service.getOverview({ range: '7d' })
      expect(after.summary.officialCost?.amount).toBeCloseTo(17.5, 6)
      expect(after.summary.platformCost?.amount).toBeCloseTo(8.75, 6)
    } finally {
      service.close()
    }
  })
})
