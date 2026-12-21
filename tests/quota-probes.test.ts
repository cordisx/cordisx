import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDefaultHomeConfig, type HomeConfig } from '../packages/cli/src/config/home-config.js'
import {
  clearOpenCodeAllowanceTelemetry,
  probeAllModelServiceQuotas,
  probeDeepSeekBalance,
  probeMoonshotBalance,
  probeOpenCodeQuota,
  probeOpenRouterQuota,
  probeSiliconFlowBalance,
  recordOpenCodeAllowanceHeaders,
} from '../packages/cli/src/quota/provider-quota-probes.js'
import {
  decodeNonSensitiveJwtClaims,
  probeAgyQuota,
  probeAllRuntimeQuotas,
  probeClaudeCodeQuota,
  probeCodexProfileQuota,
  probeDshQuota,
} from '../packages/cli/src/quota/runtime-quota-probes.js'
import { QuotaService } from '../packages/cli/src/quota/service.js'

const tempDirs: string[] = []
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${header}.${body}.fake-signature-secret`
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

afterEach(async () => {
  clearOpenCodeAllowanceTelemetry()
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('decodeNonSensitiveJwtClaims', () => {
  it('extracts email and chatgpt_plan_type without exposing token', () => {
    const token = makeFakeJwt({
      email: 'alice@example.com',
      'https://api.openai.com/auth': { chatgpt_plan_type: 'pro' },
      secret_stuff: 'never-expose',
    })
    expect(decodeNonSensitiveJwtClaims(token)).toEqual({
      email: 'alice@example.com',
      planType: 'pro',
    })
  })

  it('returns empty object for malformed token', () => {
    expect(decodeNonSensitiveJwtClaims('not-a-jwt')).toEqual({})
    expect(decodeNonSensitiveJwtClaims(undefined)).toEqual({})
  })
})

describe('runtime quota probes', () => {
  it('probes Codex wham/usage API and never leaks tokens in serialized output', async () => {
    const root = await makeTempDir('cx-quota-codex-')
    const cordisxHome = path.join(root, '.cordisx')
    const codexHome = path.join(root, '.codex')
    await mkdir(codexHome, { recursive: true })
    const accessToken = 'eyJ_super_secret_access_token_value'
    const refreshToken = 'rt_super_secret_refresh_token_value'
    const idToken = makeFakeJwt({
      email: 'dev@cordisx.test',
      'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' },
    })
    await writeFile(
      path.join(codexHome, 'auth.json'),
      JSON.stringify({
        tokens: {
          access_token: accessToken,
          refresh_token: refreshToken,
          id_token: idToken,
          account_id: 'acct_123',
        },
      }),
    )

    const fetchFn = vi.fn(async (url: string | URL, init?: RequestInit) => {
      expect(String(url)).toBe('https://chatgpt.com/backend-api/wham/usage')
      const headers = new Headers(init?.headers)
      expect(headers.get('authorization')).toBe(`Bearer ${accessToken}`)
      expect(headers.get('chatgpt-account-id')).toBe('acct_123')
      return jsonResponse({
        rate_limit: {
          primary_window: { used_percent: 42, reset_at: '2026-12-22T12:00:00Z' },
          secondary_window: { used_percent: 88, reset_at: '2026-12-28T00:00:00Z' },
        },
        credits: { balance: 12.5 },
      })
    })

    const entry = await probeCodexProfileQuota(
      {
        homeDir: cordisxHome,
        userHomeDir: root,
        config: undefined,
        env: {},
        fetchFn,
        now: () => new Date('2026-12-22T05:00:00Z'),
      },
      { id: 'default', displayName: 'Default', dataMode: 'shared' },
    )

    expect(entry.status).toBe('warning')
    expect(entry.source).toBe('live-api')
    expect(entry.accountLabel).toBe('dev@cordisx.test')
    expect(entry.planLabel).toBe('plus')
    expect(entry.windows).toHaveLength(2)
    expect(entry.windows[0]).toMatchObject({ id: 'primary-5h', usedPercent: 42, remainingPercent: 58 })
    expect(entry.windows[1]).toMatchObject({ id: 'secondary-7d', usedPercent: 88, remainingPercent: 12 })
    expect(entry.balance).toMatchObject({ amount: 12.5, currency: 'USD' })

    const serialized = JSON.stringify(entry)
    expect(serialized).not.toContain(accessToken)
    expect(serialized).not.toContain(refreshToken)
    expect(serialized).not.toContain(idToken)
  })

  it('falls back to latest Codex session JSONL rate_limits when live API fails', async () => {
    const root = await makeTempDir('cx-quota-fallback-')
    const cordisxHome = path.join(root, '.cordisx')
    const codexHome = path.join(cordisxHome, 'apps', 'codex', 'profiles', 'work', 'codex-home')
    const sessionsDir = path.join(codexHome, 'sessions', '2026', '12', '22')
    await mkdir(sessionsDir, { recursive: true })
    await writeFile(
      path.join(codexHome, 'auth.json'),
      JSON.stringify({ tokens: { access_token: 'tok_secret_abc' } }),
    )
    await writeFile(
      path.join(sessionsDir, 'rollout-1.jsonl'),
      [
        JSON.stringify({ type: 'meta' }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'token_count',
            rate_limits: {
              primary: { used_percent: 100, resets_at: 1797940800 },
              secondary: { used_percent: 33, resets_at: 1798459200 },
            },
          },
        }),
      ].join('\n'),
    )

    const fetchFn = vi.fn(async () => new Response('down', { status: 503 }))
    const entry = await probeCodexProfileQuota(
      {
        homeDir: cordisxHome,
        userHomeDir: root,
        config: undefined,
        env: {},
        fetchFn,
        now: () => new Date('2026-12-22T05:00:00Z'),
      },
      { id: 'work', displayName: 'Work', dataMode: 'host-isolated' },
    )

    expect(entry.source).toBe('local-session')
    expect(entry.status).toBe('exhausted')
    expect(entry.windows).toHaveLength(2)
    expect(entry.windows[0]?.usedPercent).toBe(100)
    expect(JSON.stringify(entry)).not.toContain('tok_secret_abc')
  })

  it('probes all configured Codex profiles alongside Claude, AGY, and DSH', async () => {
    const root = await makeTempDir('cx-quota-all-')
    const cordisxHome = path.join(root, '.cordisx')
    const config: HomeConfig = {
      ...createDefaultHomeConfig(),
      apps: {
        codex: {
          defaultProfile: 'default',
          profiles: {
            default: { displayName: 'Default', dataMode: 'shared' },
            work: { displayName: 'Work', dataMode: 'host-isolated' },
          },
        },
      },
    }
    const entries = await probeAllRuntimeQuotas({
      homeDir: cordisxHome,
      userHomeDir: root,
      config,
      env: {},
      fetchFn: vi.fn(async () => jsonResponse({})),
      readKeychain: async () => undefined,
      now: () => new Date('2026-12-22T05:00:00Z'),
    })
    expect(entries.map(e => e.id)).toEqual([
      'runtime:codex:default',
      'runtime:codex:work',
      'runtime:claude-code:default',
      'runtime:agy:default',
      'runtime:dsh:default',
    ])
  })

  it('probes Claude Code OAuth usage and handles expired tokens cleanly', async () => {
    const root = await makeTempDir('cx-quota-claude-')
    const claudeDir = path.join(root, '.claude')
    await mkdir(claudeDir, { recursive: true })
    const secretToken = 'sk-ant-oat01-super-secret-value'
    await writeFile(
      path.join(claudeDir, '.credentials.json'),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: secretToken,
          subscriptionType: 'max',
          expiresAt: Date.parse('2027-01-01T00:00:00Z'),
        },
      }),
    )

    const fetchFn = vi.fn(async (url: string | URL, init?: RequestInit) => {
      expect(String(url)).toBe('https://api.anthropic.com/api/oauth/usage')
      const headers = new Headers(init?.headers)
      expect(headers.get('anthropic-beta')).toBe('oauth-2025-04-20')
      return jsonResponse({
        five_hour: { utilization: 25.4, resets_at: '2026-12-22T09:00:00Z' },
        seven_day: { utilization: 61.0, resets_at: '2026-12-29T00:00:00Z' },
      })
    })
    const entry = await probeClaudeCodeQuota({
      homeDir: root,
      userHomeDir: root,
      config: undefined,
      env: { CLAUDE_CONFIG_DIR: claudeDir },
      fetchFn,
      readKeychain: async () => undefined,
      now: () => new Date('2026-12-22T05:00:00Z'),
    })
    expect(entry.status).toBe('ok')
    expect(entry.planLabel).toBe('max')
    expect(entry.windows).toHaveLength(2)
    expect(JSON.stringify(entry)).not.toContain(secretToken)

    // Expired token should degrade cleanly without calling network
    const fetchSpy = vi.fn()
    const expired = await probeClaudeCodeQuota({
      homeDir: root,
      userHomeDir: root,
      config: undefined,
      env: { CLAUDE_CONFIG_DIR: claudeDir },
      fetchFn: fetchSpy,
      readKeychain: async () => undefined,
      now: () => new Date('2028-01-01T00:00:00Z'),
    })
    expect(expired.status).toBe('unauthenticated')
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('detects AGY install state and probes DSH DeepSeek balance when configured', async () => {
    const root = await makeTempDir('cx-quota-agy-dsh-')
    await mkdir(path.join(root, '.gemini', 'antigravity'), { recursive: true })
    const agy = await probeAgyQuota({
      homeDir: root,
      userHomeDir: root,
      config: undefined,
      env: {},
      fetchFn: vi.fn(),
      now: () => new Date('2026-12-22T05:00:00Z'),
    })
    expect(agy.status).toBe('unsupported')

    const dsh = await probeDshQuota({
      homeDir: root,
      userHomeDir: root,
      config: undefined,
      env: { DEEPSEEK_API_KEY: 'sk-deepseek-secret-test' },
      fetchFn: vi.fn(async () =>
        jsonResponse({
          is_available: true,
          balance_infos: [{
            currency: 'CNY',
            total_balance: '88.50',
            granted_balance: '10.00',
            topped_up_balance: '78.50',
          }],
        })
      ),
      now: () => new Date('2026-12-22T05:00:00Z'),
    })
    expect(dsh.status).toBe('ok')
    expect(dsh.balance).toMatchObject({ amount: 88.5, currency: 'CNY', granted: 10, toppedUp: 78.5 })
    expect(JSON.stringify(dsh)).not.toContain('sk-deepseek-secret-test')
  })
})

describe('provider quota probes', () => {
  const now = () => new Date('2026-12-22T05:00:00Z')

  it('probes DeepSeek balance', async () => {
    const entry = await probeDeepSeekBalance({
      id: 'provider:deepseek',
      kind: 'model-service',
      providerId: 'deepseek',
      displayName: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'sk-ds-secret-123456',
      fetchFn: vi.fn(async () =>
        jsonResponse({
          is_available: true,
          balance_infos: [{
            currency: 'USD',
            total_balance: '42.10',
            granted_balance: '2.00',
            topped_up_balance: '40.10',
          }],
        })
      ),
      now,
    })
    expect(entry.status).toBe('ok')
    expect(entry.balance).toMatchObject({ amount: 42.1, currency: 'USD', granted: 2, toppedUp: 40.1 })
    expect(JSON.stringify(entry)).not.toContain('sk-ds-secret-123456')
  })

  it('probes OpenRouter credits and key limits', async () => {
    const fetchFn = vi.fn(async (url: string | URL) => {
      if (String(url).endsWith('/credits')) {
        return jsonResponse({ data: { total_credits: 100, total_usage: 90 } })
      }
      return jsonResponse({
        data: { limit: 50, limit_remaining: 5, usage_daily: 1.2, usage_weekly: 8.5, usage_monthly: 45 },
      })
    })
    const entry = await probeOpenRouterQuota({
      id: 'provider:openrouter',
      kind: 'model-service',
      providerId: 'openrouter',
      displayName: 'OpenRouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-secret-999999',
      fetchFn,
      now,
    })
    expect(entry.status).toBe('warning')
    expect(entry.balance).toMatchObject({ amount: 10, currency: 'USD', used: 90, limit: 50, limitRemaining: 5 })
    expect(entry.windows[0]?.usedPercent).toBe(90)
    expect(JSON.stringify(entry)).not.toContain('sk-or-secret-999999')
  })

  it('handles OpenCode Go graceful fallback, oc_sk_ console probe, and passive headers', async () => {
    const fallback = await probeOpenCodeQuota({
      id: 'provider:opencode-go',
      kind: 'model-service',
      providerId: 'opencode-go',
      displayName: 'OpenCode Go',
      baseUrl: 'https://opencode.ai/v1',
      apiKey: 'regular-key',
      fetchFn: vi.fn(),
      now,
    })
    expect(fallback.status).toBe('unsupported')
    expect(fallback.dashboardUrl).toBe('https://opencode.ai')
    expect(fallback.errorMessage).toContain('OpenCode Go')

    recordOpenCodeAllowanceHeaders('opencode-go', {
      'x-opencode-allowance-used-percent': '72',
      'x-opencode-allowance-reset-at': '2026-12-23T00:00:00Z',
    })
    const fromHeader = await probeOpenCodeQuota({
      id: 'provider:opencode-go',
      kind: 'model-service',
      providerId: 'opencode-go',
      displayName: 'OpenCode Go',
      baseUrl: 'https://opencode.ai/v1',
      apiKey: 'regular-key',
      fetchFn: vi.fn(),
      now,
    })
    expect(fromHeader.source).toBe('response-header')
    expect(fromHeader.windows[0]?.usedPercent).toBe(72)

    const fromConsole = await probeOpenCodeQuota({
      id: 'provider:opencode-go',
      kind: 'model-service',
      providerId: 'opencode-go',
      displayName: 'OpenCode Go',
      baseUrl: 'https://opencode.ai/v1',
      apiKey: 'oc_sk_console_secret_123',
      fetchFn: vi.fn(async () => jsonResponse({ used_percent: 30, total_cost: 4.5 })),
      now,
    })
    expect(fromConsole.source).toBe('live-api')
    expect(fromConsole.windows[0]?.usedPercent).toBe(30)
    expect(JSON.stringify(fromConsole)).not.toContain('oc_sk_console_secret_123')
  })

  it('probes Moonshot and SiliconFlow balances', async () => {
    const moonshot = await probeMoonshotBalance({
      id: 'provider:moonshot',
      kind: 'model-service',
      providerId: 'moonshot',
      displayName: 'Moonshot',
      baseUrl: 'https://api.moonshot.cn/v1',
      apiKey: 'sk-ms-secret-1234',
      fetchFn: vi.fn(async () =>
        jsonResponse({ data: { available_balance: 15.5, voucher_balance: 5, cash_balance: 10.5 } })
      ),
      now,
    })
    expect(moonshot.status).toBe('ok')
    expect(moonshot.balance).toMatchObject({ amount: 15.5, currency: 'CNY', granted: 5, toppedUp: 10.5 })

    const silicon = await probeSiliconFlowBalance({
      id: 'provider:siliconflow',
      kind: 'model-service',
      providerId: 'siliconflow',
      displayName: 'SiliconFlow',
      baseUrl: 'https://api.siliconflow.cn/v1',
      apiKey: 'sk-sf-secret-1234',
      fetchFn: vi.fn(async () =>
        jsonResponse({ data: { totalBalance: '24.00', balance: '4.00', chargeBalance: '20.00' } })
      ),
      now,
    })
    expect(silicon.status).toBe('ok')
    expect(silicon.balance).toMatchObject({ amount: 24, currency: 'CNY', granted: 4, toppedUp: 20 })
  })

  it('matches model-service providers from config and supports TTL caching + single-flight', async () => {
    const homeDir = await makeTempDir('cx-quota-svc-')
    const configPath = path.join(homeDir, 'config.json')
    const config: HomeConfig = {
      ...createDefaultHomeConfig(),
      environmentVariables: [
        { name: 'CORDISX_KEY_DEEPSEEK', value: 'sk-ds-cached-secret', enabled: true },
      ],
      providers: [
        {
          id: 'deepseek',
          kind: 'model-service',
          displayName: 'DeepSeek',
          baseUrl: 'https://api.deepseek.com',
          apiKeyEnv: 'CORDISX_KEY_DEEPSEEK',
          protocols: ['openai-completions'],
          enabled: true,
        },
      ],
    }
    await writeFile(configPath, JSON.stringify(config))

    let calls = 0
    const fetchFn = vi.fn(async () => {
      calls += 1
      await new Promise(resolve => setTimeout(resolve, 15))
      return jsonResponse({
        is_available: true,
        balance_infos: [{ currency: 'CNY', total_balance: '50.00' }],
      })
    })
    let nowMs = Date.parse('2026-12-22T05:00:00Z')
    const service = new QuotaService({
      homeDir,
      userHomeDir: homeDir,
      configPath,
      env: {},
      fetchFn,
      readKeychain: async () => undefined,
      now: () => new Date(nowMs),
      cacheTtlMs: 60_000,
    })

    const [a, b] = await Promise.all([service.getSnapshot(), service.getSnapshot()])
    expect(calls).toBe(1)
    expect(a.cached).toBe(false)
    expect(b.cached).toBe(false)

    const cached = await service.getSnapshot()
    expect(cached.cached).toBe(true)
    expect(calls).toBe(1)

    const forced = await service.getSnapshot({ forceRefresh: true })
    expect(forced.cached).toBe(false)
    expect(calls).toBe(2)

    nowMs += 61_000
    await service.getSnapshot()
    expect(calls).toBe(3)

    const list = await probeAllModelServiceQuotas({ config, env: {}, fetchFn, now })
    expect(list).toHaveLength(1)
    expect(JSON.stringify(list)).not.toContain('sk-ds-cached-secret')
  })
})
