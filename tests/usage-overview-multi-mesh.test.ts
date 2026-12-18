import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { LOCAL_OWNER_PRINCIPAL, type ManagerPrincipal } from '../packages/cli/src/cli/manager-auth-principal.js'
import { handleManagerWebUsageRoutes } from '../packages/cli/src/cli/manager-web-usage-routes.js'
import {
  getAggregatedUsageOverview,
  mergeUsageOverviewResponses,
} from '../packages/cli/src/local-history/usage-overview-aggregator.js'
import { UsageOverviewService } from '../packages/cli/src/local-history/usage-overview-service.js'
import { handleMeshPeerHttpRoutes, MeshNodeService } from '../packages/cli/src/mesh/index.js'
import type { UsageOverviewResponse } from '../packages/cli/src/usage-overview-contracts.js'

const cleanupQueue: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanupQueue.length > 0) {
    const fn = cleanupQueue.pop()!
    await fn().catch(() => undefined)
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

async function writeCodexSession(input: {
  readonly codexHome: string
  readonly sessionId: string
  readonly providerId: string
  readonly model: string
  readonly cwd: string
  readonly title: string
  readonly timestamp: string
  readonly inputTokens: number
  readonly cachedInputTokens: number
  readonly outputTokens: number
  readonly reasoningTokens?: number
}): Promise<void> {
  const dir = path.join(input.codexHome, 'sessions', '2026', '12', '15')
  await mkdir(dir, { recursive: true })
  const total = input.inputTokens + input.outputTokens
  await writeFile(
    path.join(dir, `rollout-2026-12-15-${input.sessionId}.jsonl`),
    jsonLines([
      {
        timestamp: input.timestamp,
        type: 'session_meta',
        payload: { id: input.sessionId, cwd: input.cwd, model_provider: input.providerId, source: 'cli' },
      },
      {
        timestamp: input.timestamp,
        type: 'turn_context',
        payload: { model: input.model, cwd: input.cwd },
      },
      {
        timestamp: input.timestamp,
        type: 'event_msg',
        payload: { type: 'user_message', message: input.title },
      },
      {
        timestamp: input.timestamp,
        ordinal: 1,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: input.inputTokens,
              cached_input_tokens: input.cachedInputTokens,
              cache_write_input_tokens: 0,
              output_tokens: input.outputTokens,
              reasoning_output_tokens: input.reasoningTokens ?? 0,
              total_tokens: total,
            },
            last_token_usage: {
              input_tokens: input.inputTokens,
              cached_input_tokens: input.cachedInputTokens,
              cache_write_input_tokens: 0,
              output_tokens: input.outputTokens,
              reasoning_output_tokens: input.reasoningTokens ?? 0,
              total_tokens: total,
            },
          },
        },
      },
    ]),
  )
}

interface StartedUsageMeshNode {
  readonly service: MeshNodeService
  readonly usageOverview?: UsageOverviewService
  readonly server: Server
  readonly origin: string
  readonly nodeId: string
}

async function startUsageMeshNode(options: {
  readonly displayName: string
  readonly usageOverview?: UsageOverviewService
  readonly legacy404?: boolean
}): Promise<StartedUsageMeshNode> {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-mesh-usage-'))
  let origin = ''
  const service = new MeshNodeService({
    homeDir,
    autoInitIfPresent: false,
    includeGlobalCapabilities: false,
    disableBuiltinAdbAdapter: true,
    disableBuiltinCuaAdapter: true,
    getEndpoints: () => (origin ? [{ transport: 'lan-http', url: origin, priority: 10 }] : []),
  })

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const rawUrl = req.url ?? '/'
    if (options.legacy404 && rawUrl.startsWith('/mesh/v1/usage/overview')) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND' }))
      return
    }
    if (
      await handleMeshPeerHttpRoutes({
        request: req,
        response: res,
        service,
        ...(options.usageOverview ? { usageOverview: options.usageOverview } : {}),
      })
    ) {
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND' }))
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  origin = `http://127.0.0.1:${port}`

  const identity = await service.init({ displayName: options.displayName })

  cleanupQueue.push(async () => {
    await service.close()
    server.closeAllConnections?.()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(homeDir, { recursive: true, force: true })
  })

  return {
    service,
    ...(options.usageOverview ? { usageOverview: options.usageOverview } : {}),
    server,
    origin,
    nodeId: identity.nodeId,
  }
}

describe('UsageOverview multi-select filtering and multi-device Mesh aggregation', () => {
  it('supports multi-select providerIds & models in UsageOverviewService and HTTP query params while preserving availableFilters', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-usage-multi-'))
    const codexHome = path.join(root, '.codex')
    const nowMs = Date.parse('2026-12-15T18:00:00.000Z')

    await writeCodexSession({
      codexHome,
      sessionId: '11111111-1111-4111-8111-111111111111',
      providerId: 'openai',
      model: 'gpt-5.4',
      cwd: '/workspace/app-a',
      title: 'OpenAI GPT-5.4 task',
      timestamp: '2026-12-15T10:00:00.000Z',
      inputTokens: 1000,
      cachedInputTokens: 500,
      outputTokens: 200,
    })
    await writeCodexSession({
      codexHome,
      sessionId: '22222222-2222-4222-8222-222222222222',
      providerId: 'fm-aiden',
      model: 'claude-sonnet-4-6',
      cwd: '/workspace/app-b',
      title: 'Aiden Claude task',
      timestamp: '2026-12-15T11:00:00.000Z',
      inputTokens: 2000,
      cachedInputTokens: 1000,
      outputTokens: 400,
    })
    await writeCodexSession({
      codexHome,
      sessionId: '33333333-3333-4333-8333-333333333333',
      providerId: 'custom-gw',
      model: 'gemini-2.5-pro',
      cwd: '/workspace/app-c',
      title: 'Gateway Gemini task',
      timestamp: '2026-12-15T12:00:00.000Z',
      inputTokens: 3000,
      cachedInputTokens: 1500,
      outputTokens: 500,
    })

    const service = new UsageOverviewService({ codexHome, now: () => nowMs })
    cleanupQueue.push(async () => {
      service.close()
      await rm(root, { recursive: true, force: true })
    })

    // Service-level multi-select providers
    const twoProviders = await service.getOverview({
      range: '7d',
      providerIds: ['openai', 'fm-aiden'],
    })
    expect(twoProviders.summary.totalTokens).toBe(1200 + 2400)
    expect(twoProviders.summary.sessionCount).toBe(2)
    expect(twoProviders.availableFilters.providers).toHaveLength(3)
    expect(twoProviders.availableFilters.models).toHaveLength(3)

    // Service-level multi-select models
    const twoModels = await service.getOverview({
      range: '7d',
      models: ['gpt-5.4', 'gemini-2.5-pro'],
    })
    expect(twoModels.summary.totalTokens).toBe(1200 + 3500)
    expect(twoModels.byModel.map(m => m.model)).toEqual(['gemini-2.5-pro', 'gpt-5.4'])

    // Backwards-compatible singular query param
    const singularRes = makeMockResponse()
    await handleManagerWebUsageRoutes({
      request: { method: 'GET' } as IncomingMessage,
      response: singularRes.response,
      url: new URL('http://127.0.0.1/api/usage/overview?range=7d&providerId=openai'),
      principal: LOCAL_OWNER_PRINCIPAL,
      usageOverview: service,
      activeSession: () => true,
      revoked: () => {},
    })
    expect(singularRes.status()).toBe(200)
    expect((singularRes.body() as UsageOverviewResponse).summary.totalTokens).toBe(1200)

    // Repeated query params (?providerId=a&providerId=b)
    const repeatedRes = makeMockResponse()
    await handleManagerWebUsageRoutes({
      request: { method: 'GET' } as IncomingMessage,
      response: repeatedRes.response,
      url: new URL('http://127.0.0.1/api/usage/overview?range=7d&providerId=openai&providerId=custom-gw'),
      principal: LOCAL_OWNER_PRINCIPAL,
      usageOverview: service,
      activeSession: () => true,
      revoked: () => {},
    })
    expect(repeatedRes.status()).toBe(200)
    expect((repeatedRes.body() as UsageOverviewResponse).summary.totalTokens).toBe(1200 + 3500)

    // Comma-separated plural query params (?models=a,b)
    const commaRes = makeMockResponse()
    await handleManagerWebUsageRoutes({
      request: { method: 'GET' } as IncomingMessage,
      response: commaRes.response,
      url: new URL('http://127.0.0.1/api/usage/overview?range=7d&models=gpt-5.4,claude-sonnet-4-6'),
      principal: LOCAL_OWNER_PRINCIPAL,
      usageOverview: service,
      activeSession: () => true,
      revoked: () => {},
    })
    expect(commaRes.status()).toBe(200)
    expect((commaRes.body() as UsageOverviewResponse).summary.totalTokens).toBe(1200 + 2400)
    expect((commaRes.body() as UsageOverviewResponse).availableFilters.models).toHaveLength(3)
  })

  it('merges multi-node usage responses accurately across summary, byDay, byModel, byProvider, byProject, and topSessions', () => {
    const nodeA: UsageOverviewResponse = {
      range: '7d',
      generatedAt: '2026-12-15T12:00:00.000Z',
      coverage: { observedSources: 2, scannedFiles: 2, skippedSources: 0, partial: false, runtimes: ['codex'] },
      summary: {
        totalTokens: 1500,
        inputTokens: 1000,
        cachedInputTokens: 600,
        outputTokens: 500,
        reasoningTokens: 100,
        cacheHitRate: 0.6,
        sessionCount: 2,
        turnCount: 3,
        toolCallCount: 4,
        avgTokensPerTurn: 500,
        officialCost: { amount: 1.5, currency: 'USD', coverage: 'full', pricedTokens: 1500, unpricedTokens: 0 },
        platformCost: null,
      },
      byDay: [
        {
          date: '2026-12-14',
          totalTokens: 500,
          inputTokens: 400,
          cachedInputTokens: 200,
          outputTokens: 100,
          turns: 1,
          sessions: 1,
          officialCost: { amount: 0.5, currency: 'USD', coverage: 'full', pricedTokens: 500, unpricedTokens: 0 },
          platformCost: null,
        },
        {
          date: '2026-12-15',
          totalTokens: 1000,
          inputTokens: 600,
          cachedInputTokens: 400,
          outputTokens: 400,
          turns: 2,
          sessions: 1,
          officialCost: { amount: 1.0, currency: 'USD', coverage: 'full', pricedTokens: 1000, unpricedTokens: 0 },
          platformCost: null,
        },
      ],
      byModel: [
        {
          model: 'gpt-5.4',
          canonicalModel: 'gpt-5.4',
          providerIds: ['openai'],
          totalTokens: 1500,
          inputTokens: 1000,
          cachedInputTokens: 600,
          outputTokens: 500,
          reasoningTokens: 100,
          cacheHitRate: 0.6,
          turns: 3,
          sessions: 2,
          share: 1,
          officialCost: { amount: 1.5, currency: 'USD', coverage: 'full', pricedTokens: 1500, unpricedTokens: 0 },
          platformCost: null,
        },
      ],
      byProvider: [
        {
          providerId: 'openai',
          label: 'Codex (OpenAI)',
          runtime: 'codex',
          totalTokens: 1500,
          inputTokens: 1000,
          cachedInputTokens: 600,
          outputTokens: 500,
          reasoningTokens: 100,
          cacheHitRate: 0.6,
          turns: 3,
          sessions: 2,
          share: 1,
          officialCost: { amount: 1.5, currency: 'USD', coverage: 'full', pricedTokens: 1500, unpricedTokens: 0 },
          platformCost: null,
        },
      ],
      byProject: [
        {
          project: 'cordisx',
          cwd: '/workspace/cordisx',
          totalTokens: 1500,
          inputTokens: 1000,
          cachedInputTokens: 600,
          outputTokens: 500,
          cacheHitRate: 0.6,
          turns: 3,
          sessions: 2,
          share: 1,
          officialCost: { amount: 1.5, currency: 'USD', coverage: 'full', pricedTokens: 1500, unpricedTokens: 0 },
          platformCost: null,
        },
      ],
      topSessions: [
        {
          sessionId: 'sess-local-1',
          providerId: 'openai',
          providerLabel: 'Codex (OpenAI)',
          title: 'Local session',
          model: 'gpt-5.4',
          canonicalModel: 'gpt-5.4',
          project: 'cordisx',
          cwd: '/workspace/cordisx',
          totalTokens: 1500,
          inputTokens: 1000,
          cachedInputTokens: 600,
          outputTokens: 500,
          reasoningTokens: 100,
          turns: 3,
          toolCalls: 4,
          updatedAt: '2026-12-15T11:00:00.000Z',
          officialCost: { amount: 1.5, currency: 'USD', coverage: 'full', pricedTokens: 1500, unpricedTokens: 0 },
          platformCost: null,
        },
      ],
      availableFilters: {
        providers: [{ id: 'openai', label: 'Codex (OpenAI)' }],
        models: ['gpt-5.4'],
      },
    }

    const nodeB: UsageOverviewResponse = {
      range: '7d',
      generatedAt: '2026-12-15T12:05:00.000Z',
      coverage: { observedSources: 3, scannedFiles: 3, skippedSources: 1, partial: false, runtimes: ['claude-code'] },
      summary: {
        totalTokens: 3500,
        inputTokens: 3000,
        cachedInputTokens: 1800,
        outputTokens: 500,
        reasoningTokens: 50,
        cacheHitRate: 0.6,
        sessionCount: 1,
        turnCount: 7,
        toolCallCount: 6,
        avgTokensPerTurn: 500,
        officialCost: { amount: 3.25, currency: 'USD', coverage: 'full', pricedTokens: 3500, unpricedTokens: 0 },
        platformCost: null,
      },
      byDay: [
        {
          date: '2026-12-15',
          totalTokens: 3500,
          inputTokens: 3000,
          cachedInputTokens: 1800,
          outputTokens: 500,
          turns: 7,
          sessions: 1,
          officialCost: { amount: 3.25, currency: 'USD', coverage: 'full', pricedTokens: 3500, unpricedTokens: 0 },
          platformCost: null,
        },
      ],
      byModel: [
        {
          model: 'gpt-5.4',
          canonicalModel: 'gpt-5.4',
          providerIds: ['fm-aiden'],
          totalTokens: 1000,
          inputTokens: 800,
          cachedInputTokens: 400,
          outputTokens: 200,
          reasoningTokens: 0,
          cacheHitRate: 0.5,
          turns: 2,
          sessions: 1,
          share: 1000 / 3500,
          officialCost: { amount: 1.0, currency: 'USD', coverage: 'full', pricedTokens: 1000, unpricedTokens: 0 },
          platformCost: null,
        },
        {
          model: 'claude-sonnet-4-6',
          canonicalModel: 'claude-sonnet-4-6',
          providerIds: ['claude-code-local'],
          totalTokens: 2500,
          inputTokens: 2200,
          cachedInputTokens: 1400,
          outputTokens: 300,
          reasoningTokens: 50,
          cacheHitRate: 1400 / 2200,
          turns: 5,
          sessions: 1,
          share: 2500 / 3500,
          officialCost: { amount: 2.25, currency: 'USD', coverage: 'full', pricedTokens: 2500, unpricedTokens: 0 },
          platformCost: null,
        },
      ],
      byProvider: [
        {
          providerId: 'claude-code-local',
          label: 'Claude Code',
          runtime: 'claude-code',
          totalTokens: 2500,
          inputTokens: 2200,
          cachedInputTokens: 1400,
          outputTokens: 300,
          reasoningTokens: 50,
          cacheHitRate: 1400 / 2200,
          turns: 5,
          sessions: 1,
          share: 2500 / 3500,
          officialCost: { amount: 2.25, currency: 'USD', coverage: 'full', pricedTokens: 2500, unpricedTokens: 0 },
          platformCost: null,
        },
        {
          providerId: 'fm-aiden',
          label: 'fm-aiden',
          totalTokens: 1000,
          inputTokens: 800,
          cachedInputTokens: 400,
          outputTokens: 200,
          reasoningTokens: 0,
          cacheHitRate: 0.5,
          turns: 2,
          sessions: 1,
          share: 1000 / 3500,
          officialCost: { amount: 1.0, currency: 'USD', coverage: 'full', pricedTokens: 1000, unpricedTokens: 0 },
          platformCost: null,
        },
      ],
      byProject: [
        {
          project: 'cordisx',
          cwd: '/srv/cordisx',
          totalTokens: 3500,
          inputTokens: 3000,
          cachedInputTokens: 1800,
          outputTokens: 500,
          cacheHitRate: 0.6,
          turns: 7,
          sessions: 1,
          share: 1,
          officialCost: { amount: 3.25, currency: 'USD', coverage: 'full', pricedTokens: 3500, unpricedTokens: 0 },
          platformCost: null,
        },
      ],
      topSessions: [
        {
          sessionId: 'sess-remote-1',
          providerId: 'claude-code-local',
          providerLabel: 'Claude Code',
          title: 'Heavy GPU server run',
          model: 'claude-sonnet-4-6',
          canonicalModel: 'claude-sonnet-4-6',
          project: 'cordisx',
          cwd: '/srv/cordisx',
          totalTokens: 3500,
          inputTokens: 3000,
          cachedInputTokens: 1800,
          outputTokens: 500,
          reasoningTokens: 50,
          turns: 7,
          toolCalls: 6,
          updatedAt: '2026-12-15T12:00:00.000Z',
          officialCost: { amount: 3.25, currency: 'USD', coverage: 'full', pricedTokens: 3500, unpricedTokens: 0 },
          platformCost: null,
        },
      ],
      availableFilters: {
        providers: [
          { id: 'claude-code-local', label: 'Claude Code' },
          { id: 'fm-aiden', label: 'fm-aiden' },
        ],
        models: ['claude-sonnet-4-6', 'gpt-5.4'],
      },
    }

    const merged = mergeUsageOverviewResponses({
      range: '7d',
      contributions: [
        { nodeId: 'node-mac', displayName: 'MacBook Pro', isSelf: true, response: nodeA },
        { nodeId: 'node-gpu', displayName: 'GPU Server', isSelf: false, response: nodeB },
      ],
      allNodes: [
        { nodeId: 'node-mac', displayName: 'MacBook Pro', isSelf: true, online: true },
        { nodeId: 'node-gpu', displayName: 'GPU Server', isSelf: false, online: true },
        { nodeId: 'node-old', displayName: 'Old Box', isSelf: false, online: true },
      ],
      nodeStatuses: [
        { nodeId: 'node-mac', displayName: 'MacBook Pro', isSelf: true, status: 'ok' },
        { nodeId: 'node-gpu', displayName: 'GPU Server', isSelf: false, status: 'ok' },
        { nodeId: 'node-old', displayName: 'Old Box', isSelf: false, status: 'unsupported', reason: 'HTTP_404' },
      ],
    })

    expect(merged.coverage.partial).toBe(true)
    expect(merged.coverage.observedSources).toBe(5)
    expect(merged.coverage.runtimes).toEqual(['claude-code', 'codex'])
    expect(merged.summary.totalTokens).toBe(5000)
    expect(merged.summary.inputTokens).toBe(4000)
    expect(merged.summary.cachedInputTokens).toBe(2400)
    expect(merged.summary.outputTokens).toBe(1000)
    expect(merged.summary.reasoningTokens).toBe(150)
    expect(merged.summary.sessionCount).toBe(3)
    expect(merged.summary.turnCount).toBe(10)
    expect(merged.summary.toolCallCount).toBe(10)
    expect(merged.summary.avgTokensPerTurn).toBe(500)
    expect(merged.summary.officialCost?.amount).toBe(4.75)

    // byDay merged chronologically
    expect(merged.byDay.map(d => [d.date, d.totalTokens])).toEqual([
      ['2026-12-14', 500],
      ['2026-12-15', 4500],
    ])

    // byModel merged gpt-5.4 across nodes (1500 + 1000 = 2500) with providerIds union
    const gpt = merged.byModel.find(m => m.model === 'gpt-5.4')
    expect(gpt?.totalTokens).toBe(2500)
    expect(gpt?.providerIds).toEqual(['fm-aiden', 'openai'])
    expect(gpt?.share).toBeCloseTo(0.5, 5)
    expect(gpt?.officialCost?.amount).toBe(2.5)

    // byProject merged cordisx across MacBook + GPU Server
    expect(merged.byProject).toHaveLength(1)
    expect(merged.byProject[0]?.totalTokens).toBe(5000)
    expect(merged.byProject[0]?.sessions).toBe(3)

    // topSessions tagged with originating node & sorted descending
    expect(merged.topSessions.map(s => [s.sessionId, s.nodeId, s.nodeDisplayName, s.totalTokens])).toEqual([
      ['sess-remote-1', 'node-gpu', 'GPU Server', 3500],
      ['sess-local-1', 'node-mac', 'MacBook Pro', 1500],
    ])

    // availableFilters union
    expect(merged.availableFilters.nodes).toHaveLength(3)
    expect(merged.availableFilters.providers.map(p => p.id).sort()).toEqual([
      'claude-code-local',
      'fm-aiden',
      'openai',
    ])
    expect(merged.availableFilters.models.sort()).toEqual(['claude-sonnet-4-6', 'gpt-5.4'])
  })

  it('fans out GET /mesh/v1/usage/overview across paired Mesh nodes and gracefully degrades for unsupported/offline peers', async () => {
    const nowMs = Date.parse('2026-12-15T18:00:00.000Z')
    const dataRoot = await mkdtemp(path.join(os.tmpdir(), 'cordisx-mesh-usage-data-'))
    const macCodex = path.join(dataRoot, 'mac-codex')
    const gpuCodex = path.join(dataRoot, 'gpu-codex')

    await writeCodexSession({
      codexHome: macCodex,
      sessionId: 'aaaaaaaa-1111-4111-8111-111111111111',
      providerId: 'openai',
      model: 'gpt-5.4',
      cwd: '/workspace/cordisx',
      title: 'MacBook session',
      timestamp: '2026-12-15T10:00:00.000Z',
      inputTokens: 1000,
      cachedInputTokens: 500,
      outputTokens: 200,
    })
    await writeCodexSession({
      codexHome: gpuCodex,
      sessionId: 'bbbbbbbb-2222-4222-8222-222222222222',
      providerId: 'fm-aiden',
      model: 'claude-sonnet-4-6',
      cwd: '/workspace/cordisx',
      title: 'GPU Server session',
      timestamp: '2026-12-15T11:00:00.000Z',
      inputTokens: 4000,
      cachedInputTokens: 2000,
      outputTokens: 800,
    })

    const macUsage = new UsageOverviewService({ codexHome: macCodex, now: () => nowMs })
    const gpuUsage = new UsageOverviewService({ codexHome: gpuCodex, now: () => nowMs })
    cleanupQueue.push(async () => {
      macUsage.close()
      gpuUsage.close()
      await rm(dataRoot, { recursive: true, force: true })
    })

    const macNode = await startUsageMeshNode({ displayName: 'MacBook Pro', usageOverview: macUsage })
    const gpuNode = await startUsageMeshNode({ displayName: 'GPU Server', usageOverview: gpuUsage })
    const noUsageNode = await startUsageMeshNode({ displayName: 'No-Usage Node' }) // returns 501
    const legacyNode = await startUsageMeshNode({ displayName: 'Legacy Node', legacy404: true }) // returns 404

    // Pair all remote nodes to MacBook Pro
    for (const remote of [gpuNode, noUsageNode, legacyNode]) {
      const invite = await macNode.service.createInvite({ ttlMs: 60_000 })
      await remote.service.joinWithInviteToken({ token: invite.token, selfEndpointOverride: remote.origin })
    }

    // 1. Default multi-device fan-out aggregates MacBook + GPU Server and marks 501 & 404 peers as unsupported
    const allAgg = await getAggregatedUsageOverview({
      usageOverview: macUsage,
      meshService: macNode.service,
      principal: LOCAL_OWNER_PRINCIPAL,
      query: { range: '7d' },
      peerTimeoutMs: 3_000,
    })
    expect(allAgg.summary.totalTokens).toBe(1200 + 4800)
    expect(allAgg.summary.sessionCount).toBe(2)
    expect(allAgg.partial).toBe(true)
    expect(allAgg.coverage.partial).toBe(true)
    expect(allAgg.availableFilters.nodes?.map(n => n.displayName)).toContain('MacBook Pro')
    expect(allAgg.availableFilters.nodes?.map(n => n.displayName)).toContain('GPU Server')
    expect(allAgg.availableFilters.nodes?.[0]?.isSelf).toBe(true)
    expect(allAgg.topSessions[0]?.nodeDisplayName).toBe('GPU Server')
    expect(allAgg.topSessions[1]?.nodeDisplayName).toBe('MacBook Pro')

    const statusByName = new Map((allAgg.nodeStatuses ?? []).map(s => [s.displayName, s.status]))
    expect(statusByName.get('MacBook Pro')).toBe('ok')
    expect(statusByName.get('GPU Server')).toBe('ok')
    expect(statusByName.get('No-Usage Node')).toBe('unsupported')
    expect(statusByName.get('Legacy Node')).toBe('unsupported')

    // 2. Explicit single-device selection (self only) -> no partial warning, strictly local tokens
    const selfOnly = await getAggregatedUsageOverview({
      usageOverview: macUsage,
      meshService: macNode.service,
      principal: LOCAL_OWNER_PRINCIPAL,
      query: { range: '7d', nodeIds: [macNode.nodeId] },
    })
    expect(selfOnly.summary.totalTokens).toBe(1200)
    expect(selfOnly.partial).toBe(false)
    expect(selfOnly.nodeStatuses).toHaveLength(1)
    expect(selfOnly.nodeStatuses?.[0]?.status).toBe('ok')

    // 3. Explicit multi-device subset + multi-select model filter via HTTP route
    const routeRes = makeMockResponse()
    await handleManagerWebUsageRoutes({
      request: { method: 'GET' } as IncomingMessage,
      response: routeRes.response,
      url: new URL(
        `http://127.0.0.1/api/usage/overview?range=7d&nodeIds=${encodeURIComponent(macNode.nodeId)},${
          encodeURIComponent(gpuNode.nodeId)
        }&model=claude-sonnet-4-6`,
      ),
      principal: LOCAL_OWNER_PRINCIPAL,
      usageOverview: macUsage,
      meshService: macNode.service,
      activeSession: () => true,
      revoked: () => {},
    })
    expect(routeRes.status()).toBe(200)
    const routeBody = routeRes.body() as UsageOverviewResponse
    expect(routeBody.summary.totalTokens).toBe(4800)
    expect(routeBody.partial).toBe(false)
    expect(routeBody.availableFilters.models.sort()).toEqual(['claude-sonnet-4-6', 'gpt-5.4'])

    // 4. Guest assertion directly hitting GET /mesh/v1/usage/overview is rejected with 403
    const guestPrincipal: ManagerPrincipal = {
      kind: 'guest',
      shareId: 's-1',
      role: 'viewer',
      scope: { kind: 'session', providerId: 'openai', remoteSessionId: 'x', allowLiveStream: false },
    }
    const guestAssertion = macNode.service.getAuth()!.signPrincipalAssertion(guestPrincipal)
    const status = await macNode.service.getStatus()
    const gpuDesc = status.peers.find(p => p.nodeId === gpuNode.nodeId)!
    const guestMeshRes = await macNode.service.httpClient.requestPeerJson({
      peer: gpuDesc,
      method: 'GET',
      pathAndQuery: '/mesh/v1/usage/overview?range=7d',
      principalAssertion: guestAssertion,
    })
    expect(guestMeshRes.ok).toBe(false)
    expect(guestMeshRes.status).toBe(403)

    // 5. Revoking macNode on gpuNode causes 403/401 on GET /mesh/v1/usage/overview and graceful 'error' status
    await gpuNode.service.revokePeer({ nodeId: macNode.nodeId, reason: 'test-revoke' })
    const blockedRes = await getAggregatedUsageOverview({
      usageOverview: macUsage,
      meshService: macNode.service,
      principal: LOCAL_OWNER_PRINCIPAL,
      query: { range: '7d', nodeIds: [macNode.nodeId, gpuNode.nodeId] },
    })
    expect(blockedRes.summary.totalTokens).toBe(1200)
    expect(blockedRes.partial).toBe(true)
    expect(blockedRes.coverage.partial).toBe(true)
    expect(blockedRes.nodeStatuses?.find(s => s.nodeId === gpuNode.nodeId)?.status).toBe('error')

    // 6. Shutting down a peer results in graceful 'offline' status without failing the overview
    await new Promise<void>(resolve => noUsageNode.server.close(() => resolve()))
    const offlineRes = await getAggregatedUsageOverview({
      usageOverview: macUsage,
      meshService: macNode.service,
      principal: LOCAL_OWNER_PRINCIPAL,
      query: { range: '7d', nodeIds: [macNode.nodeId, noUsageNode.nodeId] },
      peerTimeoutMs: 1_500,
    })
    expect(offlineRes.summary.totalTokens).toBe(1200)
    expect(offlineRes.partial).toBe(true)
    expect(offlineRes.nodeStatuses?.find(s => s.nodeId === noUsageNode.nodeId)?.status).toBe('offline')
  })

  it('supports multi-select runtime filtering across UsageOverviewService and HTTP /api/usage/overview while preserving availableFilters.runtimes', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-usage-runtime-filter-'))
    const codexHome = path.join(root, '.codex')
    const claudeHome = path.join(root, '.claude')
    const nowMs = Date.parse('2026-12-15T18:00:00.000Z')
    cleanupQueue.push(() => rm(root, { recursive: true, force: true }))

    await writeCodexSession({
      codexHome,
      sessionId: '44444444-4444-4444-8444-444444444444',
      providerId: 'openai',
      model: 'gpt-5.4',
      cwd: '/workspace/codex-app',
      title: 'Codex task',
      timestamp: '2026-12-15T10:00:00.000Z',
      inputTokens: 1000,
      cachedInputTokens: 500,
      outputTokens: 200,
    })

    const claudeDir = path.join(claudeHome, 'projects', '-workspace-claude-app')
    await mkdir(claudeDir, { recursive: true })
    await writeFile(
      path.join(claudeDir, 'claude-sess-1.jsonl'),
      jsonLines([
        {
          type: 'user',
          sessionId: 'claude-sess-1',
          cwd: '/workspace/claude-app',
          timestamp: '2026-12-15T11:00:00.000Z',
          message: { role: 'user', content: 'Claude task' },
        },
        {
          type: 'assistant',
          sessionId: 'claude-sess-1',
          cwd: '/workspace/claude-app',
          timestamp: '2026-12-15T11:01:00.000Z',
          message: {
            id: 'msg-1',
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            usage: {
              input_tokens: 2000,
              cache_read_input_tokens: 1000,
              cache_creation_input_tokens: 0,
              output_tokens: 500,
            },
          },
        },
      ]),
    )

    const svc = new UsageOverviewService({ codexHome, claudeHome, now: () => nowMs })
    cleanupQueue.push(async () => svc.close())

    const allRes = await svc.getOverview({ range: '7d' })
    expect(allRes.availableFilters.runtimes?.map(r => r.id).sort()).toEqual(['claude-code', 'codex'])
    expect(allRes.summary.totalTokens).toBe(4700)

    const codexOnly = await svc.getOverview({ range: '7d', runtimes: ['codex'] })
    expect(codexOnly.summary.totalTokens).toBe(1200)
    expect(codexOnly.byProvider.map(p => p.runtime)).toEqual(['codex'])
    expect(codexOnly.availableFilters.runtimes?.map(r => r.id).sort()).toEqual(['claude-code', 'codex'])

    const routeRes = makeMockResponse()
    await handleManagerWebUsageRoutes({
      request: { method: 'GET' } as IncomingMessage,
      response: routeRes.response,
      url: new URL('http://127.0.0.1/api/usage/overview?range=7d&runtime=claude-code'),
      principal: LOCAL_OWNER_PRINCIPAL,
      usageOverview: svc,
      activeSession: () => true,
      revoked: () => {},
    })
    expect(routeRes.status()).toBe(200)
    const body = routeRes.body() as UsageOverviewResponse
    expect(body.summary.totalTokens).toBe(3500)
    expect(body.byProvider.map(p => p.runtime)).toEqual(['claude-code'])
    expect(body.availableFilters.runtimes?.map(r => r.id).sort()).toEqual(['claude-code', 'codex'])
  })
})
