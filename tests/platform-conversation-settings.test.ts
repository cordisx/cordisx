import { projectTurns } from '../packages/cli/src/providers/local-turn-projection.js'
import { describe, expect, it } from 'vitest'
import { validCreationSettings } from '../packages/cli/src/platform-creation-settings.js'
import {
  confirmedToolRestrictions,
  modelDefaultEffort,
  modelEfforts,
  prepareCreationSettings,
} from '../packages/cli/src/providers/local-creation-settings.js'
import { parseProviderBindingRequest } from '../packages/cli/src/launcher/provider-rpc.js'
import { withExactProviderGeneration } from '../packages/cli/src/providers/fleet-exact-provider.js'
import { ProviderAdapterRegistry } from '../packages/cli/src/renderer/provider-registry.js'
import type { CodexAppServerRpc } from '../packages/cli/src/providers/codex-app-server.js'
import type { ProviderConnection } from '../packages/cli/src/providers/contracts.js'
const base = { contract: 'cordisx.platform-creation-settings/v1' as const, schemaVersion: 1 as const }

describe('Platform conversation creation restrictions', () => {
  it('rejects capability expansion, arbitrary config, injected names, duplicates and incomplete controls', () => {
    for (
      const fields of [
        {},
        { enableMcp: ['server'] },
        { disableMcp: ['a.b'] },
        { disableMcp: ['a', 'a'] },
        { reviewMcp: true, disableMcp: 'configured' },
        { disableTools: [{ server: 's', tools: ['x'], command: 'cmd' }] },
        { disableTools: [{ server: 's', tools: ['x', 'x'] }] },
        { disableTools: [{ server: 's', tools: ['x'] }], disableMcp: ['s'] },
      ]
    ) {
      expect(validCreationSettings({ ...base, ...fields })).toBe(false)
    }
  })
  it('preserves existing denials and other servers and rejects unavailable tool names before creation', async () => {
    const rpc = {
      request: async (method: string) =>
        method === 'config/read'
          ? { config: { mcp_servers: { svc: { disabled_tools: ['blocked'] } } } }
          : {
            data: [{ name: 'svc', httpOrigin: null, tools: { one: {}, two: {} } }, {
              name: 'other',
              httpOrigin: 'https://example.invalid',
              tools: { three: {} },
            }],
          },
    } as CodexAppServerRpc
    const options = { ...base, disableTools: [{ server: 'svc', tools: ['one'] }] }
    expect(await prepareCreationSettings(rpc, options, 'm', '/project')).toMatchObject({
      config: { 'mcp_servers.svc.disabled_tools': ['blocked', 'one'] },
    })
    expect(
      await prepareCreationSettings(
        rpc,
        { ...base, disableTools: [{ server: 'other', tools: ['one'] }] },
        'm',
        '/project',
      ),
    ).toBeUndefined()
    expect(await prepareCreationSettings(rpc, { ...base, reviewMcp: true }, 'm', '/project')).toBeUndefined()
  })
  it('requires a fenced singleton target for MCP review and rejects a replaced provider', async () => {
    const rpc = { requestId: 'r', token: 'secret', operation: 'mcp.review-catalog', input: { providerId: 'example' } }
    expect(() => parseProviderBindingRequest(rpc, 'secret')).toThrow('generation')
    expect(() =>
      parseProviderBindingRequest({
        ...rpc,
        generation: 'g2',
        input: { providerId: 'example', url: 'https://example.invalid' },
      }, 'secret')
    ).toThrow()
    expect(() => parseProviderBindingRequest({ ...rpc, generation: 'g2' }, 'bad')).toThrow()
    expect(() =>
      parseProviderBindingRequest({
        ...rpc,
        operation: 'models.list',
        generation: 'g2',
        input: { providerIds: ['a', 'b'] },
      }, 'secret')
    ).toThrow()
    const registry = new ProviderAdapterRegistry<ProviderConnection>()
    registry.register({
      providerId: 'example',
      generation: 'g2',
      adapter: {} as ProviderConnection,
      dispose: async () => {},
    })
    let invoked = false
    await expect(withExactProviderGeneration(registry, 'example', async () => {
      invoked = true
    }, 'g1')).rejects.toThrow()
    expect(invoked).toBe(false)
    await registry.dispose()
  })
})

it('confirms only a complete connected per-session catalog with the retained positive witness', () => {
  const settings = { ...base, disableTools: [{ server: 's', tools: ['drop'] }] }
  for (const transport of ['http', 'stdio'] as const) {
    const baseline = {
      name: 's',
      transport,
      disabled: false,
      connected: false,
      catalogComplete: true,
      tools: ['drop', 'keep', 'keep2'],
    }
    const actual = { ...baseline, connected: true, tools: ['keep', 'keep2'] }
    expect(confirmedToolRestrictions(settings, [baseline], [actual])).toBe(true)
    for (
      const patch of [
        { connected: false },
        { disabled: true },
        { catalogComplete: false },
        { tools: [] },
        { tools: ['keep'] },
        { tools: ['new', 'keep2'] },
        { tools: ['drop', 'keep', 'keep2'] },
      ]
    ) {
      expect(confirmedToolRestrictions(settings, [baseline], [{ ...actual, ...patch }])).toBe(false)
    }
    expect(
      confirmedToolRestrictions({ ...base, disableTools: [{ server: 's', tools: baseline.tools }] }, [baseline], [{
        ...actual,
        tools: [],
      }]),
    ).toBe(false)
  }
})

it('preserves unredacted tool call arguments and outputs while keeping user attachment paths summarized', () => {
  const turns = projectTurns([{
    id: 't',
    status: 'inProgress',
    items: [
      {
        id: 'm',
        type: 'mcpToolCall',
        server: 'demo',
        tool: 'echo',
        status: 'failed',
        arguments: { cmd: 'git status -sb', workdir: '/workspace/demo' },
        result: 'fatal: not a git repository',
      },
      { id: 'd', type: 'dynamicToolCall', tool: 'pending', status: 'inProgress' },
      {
        id: 'c',
        type: 'commandExecution',
        status: 'completed',
        exitCode: 0,
        command: 'pnpm test --run',
        cwd: '/workspace/demo',
        aggregatedOutput: 'ok 12 passed',
      },
      { id: 'u', type: 'userMessage', content: [{ type: 'localImage', path: '/private/file' }] },
    ],
  }])
  expect(turns[0]?.items).toEqual([
    {
      id: 'm',
      kind: 'tool',
      text: '{\n  "cmd": "git status -sb",\n  "workdir": "/workspace/demo"\n}\n\noutput:\nfatal: not a git repository',
      activity: {
        contract: 'cordisx.platform-history-activity/v1',
        schemaVersion: 1,
        kind: 'tool',
        state: 'failed',
        name: 'demo / echo',
      },
    },
    {
      id: 'd',
      kind: 'tool',
      text: 'pending · inProgress',
      activity: {
        contract: 'cordisx.platform-history-activity/v1',
        schemaVersion: 1,
        kind: 'tool',
        state: 'in-progress',
        name: 'pending',
      },
    },
    {
      id: 'c',
      kind: 'tool',
      text: '{\n  "cmd": "pnpm test --run",\n  "workdir": "/workspace/demo"\n}\n\noutput:\nok 12 passed',
      activity: {
        contract: 'cordisx.platform-history-activity/v1',
        schemaVersion: 1,
        kind: 'tool',
        state: 'completed',
        name: 'commandExecution',
        exitCode: 0,
      },
    },
    { id: 'u', kind: 'user-message', attachmentSummary: { images: 1 } },
  ])
})

it('validates modelDefaultEffort against normalized supported efforts', () => {
  const efforts = modelEfforts([
    { reasoningEffort: 'low' },
    { reasoningEffort: 'medium' },
    { reasoningEffort: 'high' },
    { reasoningEffort: 'INVALID' },
  ])
  expect(efforts).toEqual(['low', 'medium', 'high'])
  expect(modelDefaultEffort('low', efforts)).toBe('low')
  expect(modelDefaultEffort('high', efforts)).toBe('high')
  expect(modelDefaultEffort('xhigh', efforts)).toBeUndefined()
  expect(modelDefaultEffort('HIGH', efforts)).toBeUndefined()
  expect(modelDefaultEffort(' low ', efforts)).toBeUndefined()
  expect(modelDefaultEffort('', efforts)).toBeUndefined()
  expect(modelDefaultEffort(undefined, efforts)).toBeUndefined()
  expect(modelDefaultEffort(null, efforts)).toBeUndefined()
  expect(modelDefaultEffort(42, efforts)).toBeUndefined()
  expect(modelDefaultEffort('low', [])).toBeUndefined()
})
