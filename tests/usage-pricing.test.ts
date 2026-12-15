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
import { createDefaultHomeConfig, parseHomeConfig } from '../packages/cli/src/config/home-config.js'
import { lookupOfficialModelPricing, PlatformPricingRegistry } from '../packages/cli/src/local-history/index.js'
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

describe('Usage pricing catalog, overrides, platform rules, and /api/usage/pricing', () => {
  it('computes exact official public API costs and applies extensible platform pricing rules (explicit rates, multipliers, config & file overrides, registry)', async () => {
    // Official catalog matches canonical & dated slugs truthfully, and returns undefined for unknown private models
    expect(lookupOfficialModelPricing('gpt-5.4')?.inputPerMillion).toBe(2.5)
    expect(lookupOfficialModelPricing('claude-sonnet-4-6')?.outputPerMillion).toBe(15)
    expect(lookupOfficialModelPricing('gemini-2.5-pro')?.cachedInputPerMillion).toBe(0.125)
    expect(
      lookupOfficialModelPricing('fm-de2e6585b57af6e4463ecf59/aiden/aiden-local-fakemodel-admin/gpt-6.1-terra')
        ?.inputPerMillion,
    ).toBe(1)
    expect(
      lookupOfficialModelPricing('fm-de2e6585b57af6e4463ecf59/aiden/aiden-local-fakemodel-admin/custom-private-llm-v1'),
    ).toBeUndefined()

    // HomeConfig parses usagePricing strictly (legacy array format backward compatible)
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

    // Session 2: Internal custom private model — 1.5M input (0.5M cached + 1M uncached), 0.5M output
    // Official USD: null (unpriced); Platform CNY via usage-pricing.json: 1 * ¥10 + 0.5 * ¥2 + 0.5 * ¥30 = ¥26.00
    const s2 = '44444444-5555-6666-7777-888888888888'
    const rawPrivate = 'fm-de2e6585b57af6e4463ecf59/aiden/aiden-local-fakemodel-admin/custom-private-llm-v1'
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
          payload: { model: rawPrivate, cwd: '/workspace/cordisx' },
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
            id: 'fm-private-cny',
            label: 'Aiden Gateway',
            providerId: 'fm-aiden',
            modelPattern: 'custom-private-*',
            currency: 'CNY',
            inputPerMillion: 10,
            cachedInputPerMillion: 2,
            outputPerMillion: 30,
          },
        ],
      }),
    )

    // Programmatic multiplier override via PlatformPricingRegistry (50% discount on openai gpt-5.*)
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
      const privateRow = overview.byModel.find(m => m.model === rawPrivate)

      expect(gptRow?.canonicalModel).toBe('gpt-5.4')
      expect(gptRow?.officialCost?.amount).toBeCloseTo(17.75, 6)
      expect(gptRow?.officialCost?.currency).toBe('USD')
      expect(gptRow?.officialCost?.coverage).toBe('full')
      expect(gptRow?.platformCost?.amount).toBeCloseTo(8.875, 6)
      expect(gptRow?.platformCost?.currency).toBe('USD')
      expect(gptRow?.platformCost?.rate?.multiplier).toBe(0.5)

      expect(privateRow?.canonicalModel).toBe('custom-private-llm-v1')
      expect(privateRow?.officialCost).toBeNull()
      expect(privateRow?.platformCost?.amount).toBeCloseTo(26, 6)
      expect(privateRow?.platformCost?.currency).toBe('CNY')
      expect(privateRow?.platformCost?.coverage).toBe('full')

      // Summary official cost includes gpt-5.4 ($17.75) and marks partial because custom-private-llm-v1 is unpriced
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

  it('expands 2026 frontier & domestic official catalog and supports GET/PUT /api/usage/pricing overrides with immediate effect', async () => {
    expect(isGuestBlockedApiPath('/api/usage/pricing')).toBe(true)

    // Expanded domestic & Gemini 3 public API catalog coverage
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

    // 2026-12 Frontier public API catalog coverage
    expect(lookupOfficialModelPricing('gpt-6.3-astra')?.inputPerMillion).toBe(10)
    expect(lookupOfficialModelPricing('gpt-6.1-sol')?.inputPerMillion).toBe(2)
    expect(lookupOfficialModelPricing('gpt-6.1-sol')?.outputPerMillion).toBe(10)
    expect(lookupOfficialModelPricing('gpt-6.1-terra')?.inputPerMillion).toBe(1)
    expect(lookupOfficialModelPricing('gpt-6.1-terra')?.outputPerMillion).toBe(5)
    expect(lookupOfficialModelPricing('gpt-6-luna')?.outputPerMillion).toBe(0.5)
    expect(lookupOfficialModelPricing('gpt-5.4-pro')?.outputPerMillion).toBe(180)
    expect(lookupOfficialModelPricing('claude-fable-5-2')?.inputPerMillion).toBe(8)
    expect(lookupOfficialModelPricing('claude-opus-5.5')?.outputPerMillion).toBe(20)
    expect(lookupOfficialModelPricing('claude-sonnet-5.5')?.inputPerMillion).toBe(2)
    expect(lookupOfficialModelPricing('claude-haiku-5.5')?.outputPerMillion).toBe(0.5)
    expect(lookupOfficialModelPricing('gemini-4-carbon')?.outputPerMillion).toBe(20)
    expect(lookupOfficialModelPricing('gemini-4-neon')?.inputPerMillion).toBe(3)
    expect(lookupOfficialModelPricing('gemini-4-neon')?.outputPerMillion).toBe(15)
    expect(lookupOfficialModelPricing('gemini-4-hydrogen')?.inputPerMillion).toBe(1.5)
    expect(lookupOfficialModelPricing('deepseek-v4-pro')?.outputPerMillion).toBe(3.96)
    expect(lookupOfficialModelPricing('deepseek-v4.1-flash')?.cachedInputPerMillion).toBe(0.006)
    expect(lookupOfficialModelPricing('doubao-seed-2.1-pro')?.outputPerMillion).toBe(4.4)
    expect(lookupOfficialModelPricing('doubao-seed-2.1-turbo')?.inputPerMillion).toBe(0.45)
    expect(lookupOfficialModelPricing('qwen4-max')?.outputPerMillion).toBe(4.5)
    expect(lookupOfficialModelPricing('qwen3.8-max')?.inputPerMillion).toBe(2)
    expect(lookupOfficialModelPricing('qwen3.7-plus')?.outputPerMillion).toBe(1.6)
    expect(lookupOfficialModelPricing('qwen3.8-flash')?.outputPerMillion).toBe(0.47)
    expect(lookupOfficialModelPricing('kimi-k3.1-pro')?.outputPerMillion).toBe(10)
    expect(lookupOfficialModelPricing('kimi-k3')?.inputPerMillion).toBe(3)
    expect(lookupOfficialModelPricing('kimi-k2.7-code')?.outputPerMillion).toBe(4)
    expect(lookupOfficialModelPricing('glm-5.3')?.outputPerMillion).toBe(4.4)
    expect(lookupOfficialModelPricing('glm-5.3-flash')?.outputPerMillion).toBe(0.5)
    expect(lookupOfficialModelPricing('minimax-m3')?.outputPerMillion).toBe(1.2)
    expect(lookupOfficialModelPricing('minimax-m3.1-flash')?.outputPerMillion).toBe(0.6)

    // Custom official overrides (alias + custom rate) take precedence while unconfigured fictional models remain unpriced
    expect(lookupOfficialModelPricing('custom-private-llm-v1')).toBeUndefined()
    const aliased = lookupOfficialModelPricing('custom-private-llm-v1', [
      { id: 'o1', modelPattern: 'custom-private-llm-v1', mode: 'alias', aliasCatalogId: 'openai-gpt-5.4' },
    ])
    expect(aliased?.inputPerMillion).toBe(2.5)
    expect(aliased?.outputPerMillion).toBe(15)

    const customRate = lookupOfficialModelPricing('custom-private-llm-v2', [
      {
        id: 'o2',
        modelPattern: 'custom-private-*',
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
    const rawPrivateApi = 'fm-aiden::fm-1dfff787aee618c2e446c911/aiden/aiden-fengzili-4188/custom-private-llm-v1'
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
          payload: { model: rawPrivateApi, cwd: '/workspace/cordisx' },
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
      // Initially custom-private-llm-v1 has no official price (cached in responseCache)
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
      expect((memberGet.body() as { officialCatalog: unknown[] }).officialCatalog.length).toBeGreaterThanOrEqual(65)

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
            {
              id: 'priv-alias',
              modelPattern: 'custom-private-llm-v1',
              mode: 'alias',
              aliasCatalogId: 'openai-gpt-5.4',
            },
          ],
          platformRules: [
            {
              id: 'priv-half',
              label: 'Aiden 50%',
              providerId: 'fm-aiden',
              modelPattern: 'custom-private-*',
              multiplier: 0.5,
            },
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
