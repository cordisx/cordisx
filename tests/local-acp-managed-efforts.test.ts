import { describe, expect, it, vi } from 'vitest'
import { LocalAcpProvider } from '../packages/cli/src/providers/local-acp-provider.js'

vi.mock('../packages/cli/src/cli/terminal-client-check.js', () => ({
  checkTerminalClient: vi.fn(async () => '/synthetic-bin'),
}))
vi.mock('../packages/cli/src/cli/terminal-agy-policy.js', () => ({
  assertAgyGatewayPolicy: vi.fn(async () => {}),
}))
vi.mock('../packages/cli/src/config/home-config.js', async importOriginal => ({
  ...await importOriginal<typeof import('../packages/cli/src/config/home-config.js')>(),
  loadHomeConfig: vi.fn(async () => ({
    version: 1,
    defaultApp: 'codex',
    environmentVariables: [],
    providers: [],
    plugins: {},
  })),
}))

function makeProvider(runtime: 'agy' | 'dsh', models: readonly Record<string, unknown>[]) {
  return new (LocalAcpProvider as any)(
    {},
    {},
    async () => {},
    { HOME: '/tmp' },
    {
      kind: 'local-acp',
      id: `acp-${runtime}-fm-aiden`,
      displayName: runtime === 'agy' ? 'AGY' : 'DSH',
      enabled: true,
      runtime,
      serviceId: 'fm-aiden',
      configPath: '/tmp/synthetic-config.json',
      stateDirectory: '/tmp/synthetic-state',
    },
    async () => models,
  ) as LocalAcpProvider
}

describe('LocalAcpProvider managed reasoningCapabilities', () => {
  it('exposes reasoning-effort features and default effort for managed AGY models', async () => {
    const provider = makeProvider('agy', [
      {
        id: 'gemini-4-neon',
        label: 'Gemini 4 Neon',
        reasoningCapabilities: { efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
      },
      {
        id: 'plain-model',
        label: 'Plain Model',
      },
    ])
    const res = await provider.listModels()
    expect(res.ok).toBe(true)
    if (!res.ok) throw new Error('expected ok')
    expect(res.value[0]?.features).toEqual(expect.arrayContaining([
      'creation-settings/v1',
      'reasoning-effort/low',
      'reasoning-effort/medium',
      'reasoning-effort/high',
      'reasoning-effort/xhigh',
      'default-reasoning-effort/high',
    ]))
    expect(res.value[1]?.features?.some(f => f.startsWith('reasoning-effort/'))).toBe(false)
  })

  it('filters managed DSH efforts to CHANNEL_DSH_EFFORTS (none, low, high, max)', async () => {
    const provider = makeProvider('dsh', [
      {
        id: 'deepseek-v4',
        label: 'DeepSeek V4',
        reasoningCapabilities: {
          efforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
          defaultEffort: 'medium',
        },
      },
    ])
    const res = await provider.listModels()
    expect(res.ok).toBe(true)
    if (!res.ok) throw new Error('expected ok')
    const efforts = (res.value[0]?.features ?? [])
      .filter(f => f.startsWith('reasoning-effort/'))
      .map(f => f.slice('reasoning-effort/'.length))
    expect(efforts).toEqual(['none', 'low', 'high', 'max'])
    expect(res.value[0]?.features?.some(f => f.startsWith('default-reasoning-effort/'))).toBe(false)
  })
})
