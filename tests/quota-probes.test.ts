import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDefaultHomeConfig, type HomeConfig } from '../packages/cli/src/config/home-config.js'
import {
  clearOpenCodeAllowanceTelemetry,
  parseArkConnectorUsageHistory,
  probeAllModelServiceQuotas,
  probeArkConnectorQuota,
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
import {
  extractCodexRateLimitHistory,
  parseOpenCodeUsageCsvHistory,
  readBoundedFileChunk,
} from '../packages/cli/src/quota/codex-session-history.js'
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
          primary_window: {
            used_percent: 57,
            limit_window_seconds: 604800,
            reset_after_seconds: 432354,
            reset_at: 1798322515,
          },
          secondary_window: null,
        },
        credits: {
          has_credits: true,
          balance: '1536.7335505000',
          approx_local_messages: [384, 1998],
          approx_cloud_messages: [61, 384],
        },
        rate_limit_reset_credits: { available_count: 0 },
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

    expect(entry.status).toBe('ok')
    expect(entry.source).toBe('live-api')
    expect(entry.accountLabel).toBe('dev@cordisx.test')
    expect(entry.planLabel).toBe('plus')
    expect(entry.windows).toHaveLength(1)
    expect(entry.windows[0]).toMatchObject({
      id: 'primary-7d',
      label: '7d',
      usedPercent: 57,
      remainingPercent: 43,
      windowSeconds: 604800,
      resetAfterSeconds: 432354,
    })
    expect(entry.balance).toMatchObject({ amount: 1536.7335505, currency: 'USD' })
    expect(entry.details).toEqual({
      approxLocalMessages: [384, 1998],
      approxCloudMessages: [61, 384],
      resetCreditsAvailable: 0,
    })

    const serialized = JSON.stringify(entry)
    expect(serialized).not.toContain(accessToken)
    expect(serialized).not.toContain(refreshToken)
    expect(serialized).not.toContain(idToken)
  })

  it('omits raw abort error message when falling back to local-session after timeout', async () => {
    const root = await makeTempDir('cx-quota-abort-')
    const cordisxHome = path.join(root, '.cordisx')
    const codexHome = path.join(root, '.codex')
    const sessionsDir = path.join(codexHome, 'sessions', '2026', '12', '22')
    await mkdir(sessionsDir, { recursive: true })
    await writeFile(path.join(codexHome, 'auth.json'), JSON.stringify({ tokens: { access_token: 'tok_abort_test' } }))
    await writeFile(
      path.join(sessionsDir, 'rollout-1.jsonl'),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          rate_limits: {
            primary: { used_percent: 25, limit_window_seconds: 604800, resets_at: 1798459200 },
          },
        },
      }),
    )
    const abortErr = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })
    const entry = await probeCodexProfileQuota(
      {
        homeDir: cordisxHome,
        userHomeDir: root,
        config: undefined,
        env: {},
        fetchFn: vi.fn(async () => {
          throw abortErr
        }),
        now: () => new Date('2026-12-22T05:00:00Z'),
      },
      { id: 'default', displayName: 'Default', dataMode: 'shared' },
    )
    expect(entry.source).toBe('local-session')
    expect(entry.windows[0]?.label).toBe('7d')
    expect(entry.errorMessage).toBeUndefined()
  })

  it('deduplicates concurrent Codex probes sharing the same canonical codexHome', async () => {
    const root = await makeTempDir('cx-quota-dedup-')
    const cordisxHome = path.join(root, '.cordisx')
    const codexHome = path.join(root, '.codex')
    await mkdir(codexHome, { recursive: true })
    const idToken = makeFakeJwt({
      email: 'shared@cordisx.test',
      'https://api.openai.com/auth': { chatgpt_plan_type: 'promax' },
    })
    await writeFile(
      path.join(codexHome, 'auth.json'),
      JSON.stringify({ tokens: { access_token: 'tok_shared_abc', id_token: idToken } }),
    )
    const config: HomeConfig = {
      ...createDefaultHomeConfig(),
      apps: {
        codex: {
          defaultProfile: 'default',
          profiles: {
            default: { displayName: 'Default', dataMode: 'shared' },
            'cold-preview': { displayName: 'Cold Preview', dataMode: 'shared' },
            status: { displayName: 'Status', dataMode: 'shared' },
          },
        },
      },
    }
    const fetchFn = vi.fn(async () =>
      jsonResponse({
        email: 'shared@cordisx.test',
        plan_type: 'promax',
        rate_limit: {
          primary_window: { used_percent: 12, limit_window_seconds: 604800, reset_at: 1798322515 },
        },
      })
    )
    const entries = await probeAllRuntimeQuotas({
      homeDir: cordisxHome,
      userHomeDir: root,
      config,
      env: {},
      fetchFn,
      readKeychain: async () => undefined,
      execCommand: async () => {
        throw Object.assign(new Error('not found'), { code: 'ENOENT' })
      },
      now: () => new Date('2026-12-22T05:00:00Z'),
    })
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(entries.filter(e => e.runtime === 'codex').map(e => e.id)).toEqual([
      'runtime:codex:default',
      'runtime:codex:cold-preview',
      'runtime:codex:status',
    ])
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
      execCommand: async () => {
        throw Object.assign(new Error('not found'), { code: 'ENOENT' })
      },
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
      execCommand: async () => {
        throw Object.assign(new Error('not found'), { code: 'ENOENT' })
      },
      now: () => new Date('2026-12-22T05:00:00Z'),
    })
    expect(entry.status).toBe('ok')
    expect(entry.planLabel).toBe('max')
    expect(entry.windows).toHaveLength(2)
    expect(entry.windows[0]?.windowSeconds).toBe(18_000)
    expect(entry.windows[1]?.windowSeconds).toBe(604_800)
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

  it('parses real AGY CLI usage JSON and falls back cleanly when missing or unauthenticated', async () => {
    const root = await makeTempDir('cx-quota-agy-dsh-')
    await mkdir(path.join(root, '.gemini', 'antigravity'), { recursive: true })
    const agyMissing = await probeAgyQuota({
      homeDir: root,
      userHomeDir: root,
      config: undefined,
      env: {},
      fetchFn: vi.fn(),
      execCommand: async () => {
        throw Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' })
      },
      now: () => new Date('2026-12-22T05:00:00Z'),
    })
    expect(agyMissing.status).toBe('unsupported')

    const agyAuthErr = await probeAgyQuota({
      homeDir: root,
      userHomeDir: root,
      config: undefined,
      env: {},
      fetchFn: vi.fn(),
      execCommand: async () => {
        throw new Error('Not authenticated. Please sign in.')
      },
      now: () => new Date('2026-12-22T05:00:00Z'),
    })
    expect(agyAuthErr.status).toBe('unauthenticated')

    const agyLive = await probeAgyQuota({
      homeDir: root,
      userHomeDir: root,
      config: undefined,
      env: {},
      fetchFn: vi.fn(),
      execCommand: async () => ({
        stderr: '',
        stdout: JSON.stringify({
          status: 'SUCCESS',
          command: {
            name: 'usage',
            data: {
              groups: [
                {
                  name: 'Gemini Models',
                  buckets: [
                    {
                      id: 'gemini-weekly',
                      name: 'Weekly Limit Remaining',
                      window: 'weekly',
                      remaining_fraction: 0.9324,
                      reset_time: '2026-12-28T07:46:14Z',
                    },
                    {
                      id: 'gemini-5h',
                      name: 'Five Hour Limit Remaining',
                      window: '5h',
                      remaining_fraction: 0.8897,
                      reset_time: '2026-12-22T00:14:46Z',
                    },
                  ],
                },
                {
                  name: 'Claude and GPT models',
                  buckets: [
                    { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1 },
                    { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1 },
                  ],
                },
              ],
            },
          },
        }),
      }),
      now: () => new Date('2026-12-22T05:00:00Z'),
    })
    expect(agyLive.status).toBe('ok')
    expect(agyLive.source).toBe('live-api')
    expect(agyLive.windows).toHaveLength(4)
    expect(agyLive.windows[0]).toMatchObject({
      id: 'gemini-weekly',
      label: 'Gemini · 7d',
      usedPercent: 6.8,
      windowSeconds: 604_800,
    })
    expect(agyLive.windows[1]).toMatchObject({
      id: 'gemini-5h',
      label: 'Gemini · 5h',
      usedPercent: 11,
      windowSeconds: 18_000,
    })
    expect(agyLive.windows[2]?.label).toBe('Claude/GPT · 7d')
    expect(agyLive.windows[3]?.label).toBe('Claude/GPT · 5h')
    expect(agyLive.details?.modelGroups).toEqual(['Gemini Models', 'Claude and GPT models'])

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

  it('handles OpenCode Go live /zen/go/v1/usage, status renewal, empty guard, and passive headers', async () => {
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

    const emptyLive = await probeOpenCodeQuota({
      id: 'provider:opencode-go',
      kind: 'model-service',
      providerId: 'opencode-go',
      displayName: 'OpenCode Go',
      baseUrl: 'https://opencode.ai/v1',
      apiKey: 'oc_sk_empty_test',
      fetchFn: vi.fn(async () => jsonResponse({ usage: {} })),
      now,
    })
    expect(emptyLive.status).toBe('unsupported')
    expect(emptyLive.windows).toHaveLength(0)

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

    const fetchLive = vi.fn(async (url: string | URL) => {
      if (String(url).includes('/console/api/go/status')) {
        return jsonResponse({ product: 'go', termEndsAt: '2027-01-22T00:00:00.000Z' })
      }
      return jsonResponse({
        usage: {
          rolling: { status: 'ok', percent: 15, resetsAt: '2026-12-22T08:00:00.000Z' },
          weekly: { status: 'ok', percent: 30, resetsAt: '2026-12-28T00:00:00.000Z' },
          monthly: { status: 'ok', percent: 4, resetsAt: '2027-01-22T00:00:00.000Z' },
        },
      })
    })
    const fromLive = await probeOpenCodeQuota({
      id: 'provider:opencode-go',
      kind: 'model-service',
      providerId: 'opencode-go',
      displayName: 'OpenCode Go',
      baseUrl: 'https://opencode.ai/zen/go/v1',
      apiKey: 'oc_sk_console_secret_123',
      fetchFn: fetchLive,
      now,
    })
    expect(fromLive.source).toBe('live-api')
    expect(fromLive.status).toBe('ok')
    expect(fromLive.planLabel).toBe('Go')
    expect(fromLive.details?.renewalAt).toBe('2027-01-22T00:00:00.000Z')
    expect(fromLive.windows.map(w => ({ id: w.id, label: w.label, used: w.usedPercent, sec: w.windowSeconds })))
      .toEqual([
        { id: 'rolling-5h', label: '5h', used: 15, sec: 18_000 },
        { id: 'weekly-7d', label: '7d', used: 30, sec: 604_800 },
        { id: 'monthly-30d', label: '30d', used: 4, sec: 2_592_000 },
      ])
    expect(JSON.stringify(fromLive)).not.toContain('oc_sk_console_secret_123')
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
      execCommand: async () => {
        throw Object.assign(new Error('not found'), { code: 'ENOENT' })
      },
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

    // Same balance within 5 minutes is deduped in history
    const historySame = await service.getHistory('provider:deepseek')
    expect(historySame).toHaveLength(1)

    // After 5 minutes, new point is recorded
    nowMs += 5 * 60_000
    await service.getSnapshot({ forceRefresh: true })
    const historyLater = await service.getHistory('provider:deepseek')
    expect(historyLater).toHaveLength(2)
    expect(JSON.stringify(historyLater)).not.toContain('sk-ds-cached-secret')

    const list = await probeAllModelServiceQuotas({ config, env: {}, fetchFn, now })
    expect(list).toHaveLength(1)
    expect(JSON.stringify(list)).not.toContain('sk-ds-cached-secret')
  })

  it('deduplicates shared Codex profiles in QuotaService snapshot with aliasProfileIds', async () => {
    const homeDir = await makeTempDir('cx-quota-svc-dedup-')
    const codexHome = path.join(homeDir, '.codex')
    await mkdir(codexHome, { recursive: true })
    const idToken = makeFakeJwt({
      email: 'dup@cordisx.test',
      'https://api.openai.com/auth': { chatgpt_plan_type: 'promax' },
    })
    await writeFile(
      path.join(codexHome, 'auth.json'),
      JSON.stringify({ tokens: { access_token: 'tok_svc_dup', id_token: idToken } }),
    )
    const configPath = path.join(homeDir, 'config.json')
    const config: HomeConfig = {
      ...createDefaultHomeConfig(),
      apps: {
        codex: {
          defaultProfile: 'default',
          profiles: {
            default: { displayName: 'Default', dataMode: 'shared' },
            'cold-preview': { displayName: 'Cold Preview', dataMode: 'shared' },
          },
        },
      },
    }
    await writeFile(configPath, JSON.stringify(config))
    const service = new QuotaService({
      homeDir,
      userHomeDir: homeDir,
      configPath,
      env: {},
      fetchFn: vi.fn(async () =>
        jsonResponse({
          email: 'dup@cordisx.test',
          plan_type: 'promax',
          rate_limit: { primary_window: { used_percent: 40, limit_window_seconds: 604800 } },
        })
      ),
      readKeychain: async () => undefined,
      execCommand: async () => {
        throw Object.assign(new Error('not found'), { code: 'ENOENT' })
      },
      now: () => new Date('2026-12-22T05:00:00Z'),
    })
    const snap = await service.getSnapshot()
    const codexEntries = snap.entries.filter(e => e.runtime === 'codex')
    expect(codexEntries).toHaveLength(1)
    expect(codexEntries[0]?.id).toBe('runtime:codex:default')
    expect(codexEntries[0]?.aliasProfileIds).toEqual(['cold-preview'])
    // Alias profile resolves to canonical history
    const aliasHistory = await service.getHistory('runtime:codex:cold-preview')
    expect(aliasHistory).toHaveLength(1)
  })

  it('reads bounded JSONL chunks safely and backfills Codex session history + OpenCode CSV', async () => {
    const homeDir = await makeTempDir('cx-quota-backfill-')
    const codexHome = path.join(homeDir, '.codex')
    const sessionsDir = path.join(codexHome, 'sessions', '2026', '12', '22')
    await mkdir(sessionsDir, { recursive: true })
    const filePath = path.join(sessionsDir, 'rollout-hist.jsonl')
    const padding = 'x'.repeat(200)
    const lines = [
      JSON.stringify({
        timestamp: '2026-12-20T10:00:00Z',
        type: 'event_msg',
        pad: padding,
        payload: {
          rate_limits: {
            primary: { used_percent: 10, limit_window_seconds: 604800 },
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-21T10:00:00Z',
        type: 'event_msg',
        payload: {
          rate_limits: {
            primary: { used_percent: 32, limit_window_seconds: 604800 },
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-21T10:05:00Z',
        type: 'event_msg',
        payload: {
          rate_limits: {
            primary: { used_percent: 32.2, limit_window_seconds: 604800 },
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-22T02:00:00Z',
        type: 'event_msg',
        payload: {
          rate_limits: {
            primary: { used_percent: 57, limit_window_seconds: 604800 },
          },
        },
      }),
    ]
    await writeFile(filePath, lines.join('\n') + '\n')

    const tail = await readBoundedFileChunk(filePath, 10, 20)
    expect(tail.length).toBe(20)

    const backfilled = await extractCodexRateLimitHistory(codexHome)
    expect(backfilled).toHaveLength(3)
    expect(backfilled[0]?.windows[0]?.usedPercent).toBe(10)
    expect(backfilled[2]?.windows[0]?.usedPercent).toBe(57)

    const csvPoints = parseOpenCodeUsageCsvHistory(
      'day,cost_usd,requests\n2026-12-20,0.42,12\n2026-12-21,1.15,34\n',
    )
    expect(csvPoints).toHaveLength(2)
    expect(csvPoints[0]?.balanceAmount).toBe(0.42)
    expect(csvPoints[1]?.balanceAmount).toBe(1.15)
  })

  it('probes Ark Connector live usage & plan with SSH fallback and backfills usage history', async () => {
    const execCalls: Array<{ cmd: string; args: readonly string[] }> = []
    const mockExec = vi.fn(async (cmd: string, args: readonly string[]) => {
      execCalls.push({ cmd, args })
      if (cmd === 'ark-connector') {
        throw new Error('ENOENT')
      }
      if (args.includes('plan')) {
        return {
          stdout: JSON.stringify({
            ok: true,
            command: 'plan.get',
            data: { name: 'Agent Plan', planType: 'agent-plan-team', status: 'Running' },
          }),
          stderr: '',
        }
      }
      if (args.includes('history')) {
        return {
          stdout: JSON.stringify({
            ok: true,
            command: 'usage.history',
            data: {
              entries: [
                { date: '2026-12-20', amount: '0', base: '0', extra: '0' },
                { date: '2026-12-21', amount: '1.25', base: '1.25', extra: '0' },
                { date: '2026-12-22', amount: '0.0954', base: '0.0954', extra: '0' },
              ],
            },
          }),
          stderr: '',
        }
      }
      return {
        stdout: JSON.stringify({
          ok: true,
          command: 'usage.show',
          data: {
            updatedAt: '2026-12-22T06:22:46Z',
            windows: [{
              level: 'subscribe_window',
              quota: {
                remaining: '483.7755',
                resetAt: '2026-12-31T16:00:00Z',
                total: '483.8709',
                unit: 'USD',
                used: '0.0954',
              },
            }],
          },
        }),
        stderr: '',
      }
    })

    const entry = await probeArkConnectorQuota({
      id: 'provider:agent-plan',
      kind: 'model-service',
      providerId: 'agent-plan',
      displayName: 'Agent Plan',
      baseUrl: 'http://127.0.0.1:18322/v1',
      apiKey: 'local-secret-value',
      sshHost: 'dev',
      fetchFn: vi.fn(),
      execCommand: mockExec,
      now: () => new Date('2026-12-22T06:30:00Z'),
    })
    expect(entry.status).toBe('ok')
    expect(entry.planLabel).toBe('Team')
    expect(entry.balance).toMatchObject({ amount: 483.78, currency: 'USD', limit: 483.87 })
    expect(entry.windows[0]).toMatchObject({ id: 'subscribe-window', label: '30d' })
    expect(execCalls.some(call => call.cmd === 'ssh' && call.args.includes('dev'))).toBe(true)
    expect(JSON.stringify(entry)).not.toContain('local-secret-value')

    const parsedHistory = parseArkConnectorUsageHistory({
      entries: [
        { date: '2026-12-21', amount: '1.25' },
        { date: '2026-12-22', amount: '0.0954' },
      ],
    })
    expect(parsedHistory).toHaveLength(2)
    expect(parsedHistory[0]?.balanceAmount).toBe(1.25)
    expect(parsedHistory[1]?.balanceAmount).toBe(0.0954)

    const root = await makeTempDir('cx-ark-hist-')
    const configPath = path.join(root, 'config.json')
    const cfg = createDefaultHomeConfig()
    await writeFile(
      configPath,
      JSON.stringify({
        ...cfg,
        providers: [{
          id: 'agent-plan',
          kind: 'model-service',
          displayName: 'Agent Plan',
          baseUrl: 'http://127.0.0.1:18322/v1',
          apiKeyEnv: 'CORDISX_MODEL_SERVICE_AGENT_PLAN_KEY',
          protocols: ['openai-responses'],
          models: { codex: ['ark-code-latest'] },
        }],
        environmentVariables: [{
          name: 'CORDISX_ARK_CONNECTOR_SSH_HOST',
          value: 'dev',
          enabled: true,
        }],
      }),
    )
    const service = new QuotaService({
      homeDir: root,
      configPath,
      env: {},
      execCommand: mockExec,
      now: () => new Date('2026-12-22T06:30:00Z'),
    })
    const backfilled = await service.getHistory('provider:agent-plan')
    expect(backfilled).toHaveLength(3)
    expect(backfilled[1]?.balanceAmount).toBe(1.25)
  })
})
