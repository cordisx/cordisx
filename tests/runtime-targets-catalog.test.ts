import { describe, expect, it, vi } from 'vitest'
import { serviceRuntimeModelCatalog } from '../packages/cli/src/cli/service-runtime-model-catalog.js'
import {
  executeServiceTaskRequest,
  parseServiceTaskRequest,
} from '../packages/cli/src/cli/service-renderer-task-operations.js'
import {
  listControlPlaneRuntimes,
  projectModelCapability,
} from '../packages/cli/src/control-plane/service-projections.js'
import type { CordisXModelDescriptor, CordisXRuntimeModelTarget } from '../packages/cli/src/platform-contracts.js'
import { MAX_RUNTIME_CATALOG_TARGETS, validRuntimeCatalog } from '../packages/cli/src/platform-runtime-catalog.js'
import type { AnyLocalRuntimeConfig, LocalCodexProviderConfig } from '../packages/cli/src/providers/contracts.js'
import type { ProviderFleet } from '../packages/cli/src/providers/fleet.js'

function makeModel(providerId: string, modelId: string, label = modelId): CordisXModelDescriptor {
  return {
    contract: 'cordisx.platform-model/v1',
    schemaVersion: 1,
    ref: { providerId, modelId },
    hostId: providerId,
    label,
    isDefault: false,
    features: ['text'],
  }
}

function makeTarget(
  runtimeId: string,
  runtimeLabel: string,
  providerId: string,
  serviceId: string,
  serviceLabel: string,
  modelId: string,
): CordisXRuntimeModelTarget {
  return {
    runtimeId,
    runtimeLabel,
    serviceId,
    serviceLabel,
    model: makeModel(providerId, modelId),
  }
}

describe('runtime-targets catalog reliability', () => {
  it('validates multi-runtime catalogs with more than 1000 targets while capping at MAX_RUNTIME_CATALOG_TARGETS', () => {
    const targets: CordisXRuntimeModelTarget[] = []
    for (let i = 0; i < 400; i++) {
      targets.push(makeTarget('codex', 'Codex', 'openrouter', 'openrouter', 'OpenRouter', `codex-m-${i}`))
      targets.push(
        makeTarget('claude-code', 'Claude Code', 'acp-claude-code-openrouter', 'openrouter', 'OpenRouter', `cc-m-${i}`),
      )
      targets.push(makeTarget('dsh', 'DSH', 'acp-dsh-openrouter', 'openrouter', 'OpenRouter', `dsh-m-${i}`))
    }
    targets.push(makeTarget('agy', 'AGY', 'agy-local', 'native:agy', 'AGY', 'gemini-4-neon'))
    targets.push(makeTarget('aiden', 'Aiden', 'acp-aiden', 'native:aiden', 'Aiden', 'gpt-6.1-sol'))
    expect(targets.length).toBe(1202)
    expect(
      validRuntimeCatalog({
        contract: 'cordisx.platform-runtime-catalog/v1',
        schemaVersion: 1,
        targets,
      }),
    ).toBe(true)

    const oversized: CordisXRuntimeModelTarget[] = []
    for (let i = 0; i <= MAX_RUNTIME_CATALOG_TARGETS; i++) {
      oversized.push(makeTarget('codex', 'Codex', 'openrouter', 'openrouter', 'OpenRouter', `m-${i}`))
    }
    expect(
      validRuntimeCatalog({
        contract: 'cordisx.platform-runtime-catalog/v1',
        schemaVersion: 1,
        targets: oversized,
      }),
    ).toBe(false)
  })

  it('passes >1000 multi-runtime targets through executeServiceTaskRequest without rejecting the catalog', async () => {
    const targets: CordisXRuntimeModelTarget[] = []
    for (let i = 0; i < 360; i++) {
      targets.push(makeTarget('codex', 'Codex', 'openrouter', 'openrouter', 'OpenRouter', `codex-${i}`))
      targets.push(
        makeTarget('claude-code', 'Claude Code', 'acp-claude-code-openrouter', 'openrouter', 'OpenRouter', `cc-${i}`),
      )
      targets.push(makeTarget('dsh', 'DSH', 'acp-dsh-openrouter', 'openrouter', 'OpenRouter', `dsh-${i}`))
    }
    targets.push(makeTarget('agy', 'AGY', 'agy-local', 'native:agy', 'AGY', 'gemini-4-neon'))
    targets.push(makeTarget('aiden', 'Aiden', 'acp-aiden', 'native:aiden', 'Aiden', 'gpt-6.1-sol'))

    const request = parseServiceTaskRequest('runtime-targets', {})
    const result = await executeServiceTaskRequest({
      request,
      scope: {},
      platform: {
        listRuntimeTargets: async () => ({
          ok: true,
          value: {
            contract: 'cordisx.platform-runtime-catalog/v1',
            schemaVersion: 1,
            targets,
          },
        }),
      } as never,
      current: () => true,
      markEffect: vi.fn(),
    }) as { ok: boolean; value?: { targets: CordisXRuntimeModelTarget[] } }

    expect(result.ok).toBe(true)
    const runtimeIds = new Set(result.value!.targets.map(t => t.runtimeId))
    expect([...runtimeIds].sort()).toEqual(['agy', 'aiden', 'claude-code', 'codex', 'dsh'])
    expect(result.value!.targets).toHaveLength(1082)
  })

  it('returns all ready runtimes even when one local runtime hangs past the probe timeout or throws', async () => {
    const locals: AnyLocalRuntimeConfig[] = [
      {
        kind: 'local-acp',
        id: 'agy-local',
        displayName: 'AGY',
        enabled: true,
        stateDirectory: '/tmp/agy',
      },
      {
        kind: 'native-cli-acp',
        id: 'claude-code-local',
        displayName: 'Claude Code',
        runtime: 'claude-code',
        serviceId: 'native:claude-code',
        serviceLabel: 'Claude Code',
        enabled: true,
        stateDirectory: '/tmp/claude',
      },
      {
        kind: 'native-cli-acp',
        id: 'acp-aiden',
        displayName: 'Aiden',
        runtime: 'aiden',
        serviceId: 'native:aiden',
        serviceLabel: 'Aiden',
        enabled: true,
        stateDirectory: '/tmp/aiden',
      },
      {
        kind: 'local-acp',
        id: 'acp-dsh-deepseek',
        displayName: 'DSH',
        runtime: 'dsh',
        serviceId: 'deepseek',
        configPath: '/tmp/config.json',
        enabled: true,
        stateDirectory: '/tmp/dsh',
      },
    ]

    const remote: LocalCodexProviderConfig[] = [
      {
        id: 'ssh-devbox',
        kind: 'local-codex',
        displayName: 'DevBox',
        sourceProviderId: 'openai',
        codexExecutable: 'codex',
        codexHome: '/tmp/ssh-devbox',
        enabled: true,
        timeoutMs: 1000,
        remoteWorkspace: {
          workspaceId: 'ws-1',
          cwd: '/srv/project',
          label: 'DevBox',
          host: 'devbox.internal',
          port: 22,
          user: 'dev',
        },
      } as unknown as LocalCodexProviderConfig,
    ]

    const fleet = {
      listModels: vi.fn(async ({ providerIds }: { providerIds: readonly string[] }) => {
        if (providerIds.includes('openai')) {
          return { ok: true as const, value: { models: [makeModel('openai', 'gpt-5', 'GPT-5')] } }
        }
        if (providerIds[0] === 'agy-local') {
          return await new Promise<never>(() => {
            // Simulate a hung AGY CLI probe.
          })
        }
        if (providerIds[0] === 'claude-code-local') {
          return {
            ok: true as const,
            value: { models: [makeModel('claude-code-local', 'claude-opus', 'Claude Opus')] },
          }
        }
        if (providerIds[0] === 'acp-aiden') {
          throw new Error('transient aiden error')
        }
        if (providerIds[0] === 'acp-dsh-deepseek') {
          return {
            ok: true as const,
            value: { models: [makeModel('acp-dsh-deepseek', 'deepseek-chat', 'DeepSeek Chat')] },
          }
        }
        if (providerIds[0] === 'ssh-devbox') {
          return { ok: true as const, value: { models: [makeModel('ssh-devbox', 'gpt-5', 'GPT-5')] } }
        }
        return { ok: false as const, error: { code: 'adapter-unavailable' as const, message: 'unavailable' } }
      }),
    } as unknown as ProviderFleet

    const result = await serviceRuntimeModelCatalog(
      fleet,
      [{ providerId: 'openai', title: 'OpenAI' }],
      locals,
      remote,
      undefined,
      undefined,
      {},
      { probeTimeoutMs: 40 },
    )

    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected ok')
    const runtimeIds = [...new Set(result.value.targets.map(t => t.runtimeId))].sort()
    expect(runtimeIds).toEqual(['claude-code', 'codex', 'dsh'])
    expect(result.value.targets.some(t => t.workspace?.kind === 'ssh' && t.workspace.cwd === '/srv/project')).toBe(true)
    expect(validRuntimeCatalog(result.value)).toBe(true)
  })

  it('deduplicates aiden targets in listControlPlaneRuntimes when platform catalog already exposes acp-aiden', async () => {
    const res = await listControlPlaneRuntimes({
      platform: {
        listRuntimeTargets: async () => ({
          ok: true,
          value: {
            contract: 'cordisx.platform-runtime-catalog/v1',
            schemaVersion: 1,
            targets: [
              makeTarget('codex', 'Codex', 'openai', 'openai', 'OpenAI', 'gpt-5'),
              makeTarget('aiden', 'Aiden', 'acp-aiden', 'native:aiden', 'Aiden', 'gpt-6.1-sol'),
            ],
          },
        }),
      } as never,
      aiden: {
        listTargets: async () => ({
          targets: [
            {
              runtimeId: 'aiden',
              runtimeLabel: 'Aiden',
              providerId: 'acp-aiden',
              serviceId: 'native:aiden',
              serviceLabel: 'Aiden',
              model: { modelId: 'gpt-6.1-sol', label: 'gpt-6.1-sol' },
            },
          ],
        }),
      } as never,
      sshWorkspaces: [],
    })

    expect(res.ok).toBe(true)
    if (!res.ok) throw new Error('expected ok')
    const aidenTargets = res.targets.filter(t => t.runtimeId === 'aiden')
    expect(aidenTargets).toHaveLength(1)
    expect(res.runtimes.find(r => r.runtimeId === 'aiden')?.state).toBe('ready')
  })

  it('projects advertised default-reasoning-effort/<level> in projectModelCapability and falls back when absent or unsupported', () => {
    const withAdvertisedDefault = projectModelCapability({
      ...makeModel('fm-aiden', 'gpt-6.1-sol'),
      features: [
        'creation-settings/v1',
        'reasoning-effort/low',
        'reasoning-effort/medium',
        'reasoning-effort/high',
        'default-reasoning-effort/low',
      ],
    })
    expect(withAdvertisedDefault.reasoningEfforts).toEqual(['low', 'medium', 'high'])
    expect(withAdvertisedDefault.defaultReasoningEffort).toBe('low')

    const withUnsupportedDefault = projectModelCapability({
      ...makeModel('fm-aiden', 'gpt-6.1-terra'),
      features: [
        'creation-settings/v1',
        'reasoning-effort/low',
        'reasoning-effort/medium',
        'default-reasoning-effort/high',
      ],
    })
    expect(withUnsupportedDefault.defaultReasoningEffort).toBe('medium')

    const withoutDefault = projectModelCapability({
      ...makeModel('fm-aiden', 'gpt-6.1-fast'),
      features: [
        'creation-settings/v1',
        'reasoning-effort/low',
        'reasoning-effort/high',
      ],
    })
    expect(withoutDefault.defaultReasoningEffort).toBe('low')
  })

  it('emits canonical runtimeLabel for Mesh peer providers while preserving peer prefix in serviceLabel', async () => {
    const meshCodexId = 'mesh:node_fd1ffe7f47a4d2c175b8befc:openai'
    const meshAgyId = 'mesh:node_fd1ffe7f47a4d2c175b8befc:acp-agy-fm-aiden'
    const meshClaudeId = 'mesh:node_fd1ffe7f47a4d2c175b8befc:claude-code-local'
    const meshDshId = 'mesh:node_fd1ffe7f47a4d2c175b8befc:acp-dsh-agent-plan'
    const fleet = {
      providerStatuses: () => [
        { providerId: meshCodexId, displayName: 'miniapp-gear · openai', state: 'ready' },
        { providerId: meshAgyId, displayName: 'miniapp-gear · AGY', state: 'ready' },
        { providerId: meshClaudeId, displayName: 'miniapp-gear · Claude Code', state: 'ready' },
        { providerId: meshDshId, displayName: 'miniapp-gear · DSH', state: 'ready' },
      ],
      listModels: vi.fn(async ({ providerIds }: { providerIds?: string[] }) => ({
        ok: true as const,
        value: {
          models: [makeModel(providerIds![0]!, 'model-x', 'Model X')],
        },
      })),
    } as unknown as ProviderFleet

    const result = await serviceRuntimeModelCatalog(fleet, [], [], [])
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected ok')
    const byService = new Map(result.value.targets.map(t => [t.serviceId, t]))
    expect(byService.get(meshCodexId)).toMatchObject({
      runtimeId: 'codex',
      runtimeLabel: 'Codex',
      serviceLabel: 'miniapp-gear · openai',
    })
    expect(byService.get(meshAgyId)).toMatchObject({
      runtimeId: 'agy',
      runtimeLabel: 'AGY',
      serviceLabel: 'miniapp-gear · AGY',
    })
    expect(byService.get(meshClaudeId)).toMatchObject({
      runtimeId: 'claude-code',
      runtimeLabel: 'Claude Code',
      serviceLabel: 'miniapp-gear · Claude Code',
    })
    expect(byService.get(meshDshId)).toMatchObject({
      runtimeId: 'dsh',
      runtimeLabel: 'DSH',
      serviceLabel: 'miniapp-gear · DSH',
    })
  })
})
