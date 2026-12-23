import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { resolveCanonicalServiceId, resolveTargetNodeId } from '../packages/cli/src/canonical-service-id.js'
import { listTasksViaLocalHistory } from '../packages/cli/src/cli/service-local-history-router.js'
import { parseServiceTaskRequest } from '../packages/cli/src/cli/service-renderer-task-operations.js'
import { handleMeshModelServicesLocalManagerRoutes } from '../packages/cli/src/mesh/http-routes-model-services.js'
import { validRuntimeCatalog } from '../packages/cli/src/platform-runtime-catalog.js'
import { MAX_PLATFORM_NODE_IDS, validNodeIds } from '../packages/cli/src/renderer/platform/platform-manifest.js'

function createMockResponse() {
  let statusCode = 200
  let body = ''
  const headers: Record<string, string> = {}
  return {
    get statusCode() {
      return statusCode
    },
    get json() {
      return JSON.parse(body || '{}') as Record<string, unknown>
    },
    headersSent: false,
    writableEnded: false,
    writeHead(code: number, h?: Record<string, string>) {
      statusCode = code
      if (h) Object.assign(headers, h)
      this.headersSent = true
    },
    end(chunk?: string | Buffer) {
      if (chunk) body += chunk.toString()
      this.writableEnded = true
    },
  }
}

const NODE_SELF = 'node_000000000000000000000001'
const NODE_SANJIE = 'node_111111111111111111111111'
const NODE_PEER_B = 'node_222222222222222222222222'

describe('canonicalServiceId and nodeIds orthogonal routing', () => {
  it('resolves canonicalServiceId and nodeId across local, ACP-wrapped, and mesh providers', () => {
    expect(resolveCanonicalServiceId({ providerId: 'agent-plan' })).toBe('agent-plan')
    expect(resolveCanonicalServiceId({ providerId: 'acp-agy-agent-plan' })).toBe('agent-plan')
    expect(resolveCanonicalServiceId({ providerId: 'acp-dsh-fm-aiden' })).toBe('fm-aiden')
    expect(resolveCanonicalServiceId({ providerId: 'acp-claude-code-deepseek' })).toBe('deepseek')
    expect(resolveCanonicalServiceId({ providerId: `mesh:${NODE_SANJIE}:agent-plan` })).toBe('agent-plan')
    expect(resolveCanonicalServiceId({ providerId: `mesh:${NODE_SANJIE}:acp-agy-fm-aiden` })).toBe('fm-aiden')
    expect(resolveCanonicalServiceId({ providerId: 'agy-local' })).toBe('agy')
    expect(resolveCanonicalServiceId({ providerId: 'claude-code-local' })).toBe('claude-code')
    expect(resolveCanonicalServiceId({ providerId: 'acp-aiden' })).toBe('aiden')
    expect(resolveCanonicalServiceId({ providerId: 'codex' })).toBe('openai')

    expect(resolveTargetNodeId('openai')).toBe('local')
    expect(resolveTargetNodeId(`mesh:${NODE_SANJIE}:agent-plan`)).toBe(NODE_SANJIE)
  })

  it('validates nodeIds and accepts canonicalServiceId/nodeId in runtime catalog', () => {
    expect(validNodeIds(['local', NODE_SANJIE])).toBe(true)
    expect(validNodeIds(['local', 'local'])).toBe(false)
    expect(validNodeIds(Array.from({ length: MAX_PLATFORM_NODE_IDS + 1 }, (_, i) => `node_${i}`))).toBe(false)

    const parsed = parseServiceTaskRequest('list', { nodeIds: ['local'], limit: 30 })
    expect(parsed.kind).toBe('list')
    if (parsed.kind === 'list') expect(parsed.input.nodeIds).toEqual(['local'])

    expect(
      validRuntimeCatalog({
        contract: 'cordisx.platform-runtime-catalog/v1',
        schemaVersion: 1,
        targets: [
          {
            runtimeId: 'codex',
            runtimeLabel: 'Codex',
            serviceId: `mesh:${NODE_SANJIE}:agent-plan`,
            serviceLabel: '三介 · agent-plan',
            canonicalServiceId: 'agent-plan',
            nodeId: NODE_SANJIE,
            model: {
              contract: 'cordisx.platform-model/v1',
              schemaVersion: 1,
              ref: { providerId: `mesh:${NODE_SANJIE}:agent-plan`, modelId: 'seed-1' },
              hostId: NODE_SANJIE,
              label: 'seed-1',
            },
          },
        ],
      }),
    ).toBe(true)
  })

  it('listTasksViaLocalHistory skips mesh fan-out for nodeIds: ["local"] and scopes remote nodeIds', async () => {
    const fallbackList = vi.fn(async (_query: { providerIds?: readonly string[] }) => ({
      ok: true as const,
      value: {
        contract: 'cordisx.platform-session-page/v1' as const,
        schemaVersion: 1 as const,
        query: {},
        snapshotId: 'snap-1',
        sessions: [],
        totalCount: 0,
      },
    }))
    const localList = vi.fn(async () => ({
      ok: true as const,
      value: {
        contract: 'cordisx.platform-session-page/v1' as const,
        schemaVersion: 1 as const,
        query: {},
        snapshotId: 'snap-local',
        sessions: [
          {
            contract: 'cordisx.platform-session/v1',
            schemaVersion: 1,
            ref: { providerId: 'openai', remoteSessionId: 's-1' },
            hostId: 'local',
            model: { providerId: 'openai', modelId: 'gpt-5' },
            cwd: '/repo/demo',
            state: 'active',
          },
        ],
        totalCount: 1,
        nativeGroups: [{ id: 'ng:h', name: '历史', sessionCount: 2 }],
        nativeProjects: [],
        ungroupedCount: 5,
      },
    }))
    const localHistory = { list: localList, enrichSummary: (s: unknown) => s } as never

    const localRes = await listTasksViaLocalHistory({
      localHistory,
      query: { limit: 30, nodeIds: ['local'] },
      externalSummaries: () => [],
      activeMeshProviderIds: () => [`mesh:${NODE_SANJIE}:openai`, `mesh:${NODE_PEER_B}:openai`],
      warmFleetInBackground: () => {},
      fallbackList,
    })
    expect(localRes.ok).toBe(true)
    expect(fallbackList).not.toHaveBeenCalled()
    expect(localList).toHaveBeenCalledTimes(1)

    await listTasksViaLocalHistory({
      localHistory,
      query: { limit: 30, nodeIds: [NODE_PEER_B] },
      externalSummaries: () => [],
      activeMeshProviderIds: () => [`mesh:${NODE_SANJIE}:openai`, `mesh:${NODE_PEER_B}:openai`],
      warmFleetInBackground: () => {},
      fallbackList,
    })
    expect(fallbackList).toHaveBeenCalledTimes(1)
    expect(fallbackList).toHaveBeenCalledWith({ limit: 30, providerIds: [`mesh:${NODE_PEER_B}:openai`] })
  })

  it('serves GET /api/mesh/model-services and persists POST /api/mesh/model-services/devices with proxy sync', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'cordisx-mesh-ms-'))
    try {
      await writeFile(
        path.join(tmp, 'config.json'),
        JSON.stringify({
          ...createDefaultHomeConfig(),
          providers: [
            {
              id: 'agent-plan',
              kind: 'model-service',
              displayName: 'Agent Plan',
              baseUrl: 'https://example.invalid/v1',
              apiKeyEnv: 'AGENT_PLAN_KEY',
              protocols: ['openai-responses', 'openai-completions'],
              models: { shared: ['seed-1'] },
            },
          ],
        }),
      )
      const upsertExport = vi.fn(async (p: unknown) => p)
      const removeExport = vi.fn(async () => true)
      const fakeService = {
        homeDir: tmp,
        getStatus: async () => ({
          ok: true,
          self: {
            nodeId: NODE_SELF,
            displayName: 'MacBook',
            health: 'healthy',
            capabilities: { os: 'darwin', arch: 'arm64' },
            zoneIds: ['zone:default'],
            groups: [],
          },
          peers: [
            {
              nodeId: NODE_SANJIE,
              displayName: 'Server1',
              health: 'healthy',
              capabilities: { os: 'linux', arch: 'x64' },
              zoneId: 'zone:default',
              groups: [],
            },
          ],
        }),
        getLocalTaskBridge: () => ({
          providerStatuses: () => [
            { providerId: 'agent-plan', displayName: 'Agent Plan', state: 'ready' },
            { providerId: `mesh:${NODE_SANJIE}:agent-plan`, displayName: 'Server1 · agent-plan', state: 'ready' },
            { providerId: `mesh:${NODE_SANJIE}:fm-aiden`, displayName: 'Server1 · fm-aiden', state: 'ready' },
          ],
        }),
        phase2: {
          modelProxy: {
            listLocalExports: async () => [],
            upsertExport,
            removeExport,
          },
        },
      } as never

      const getRes = createMockResponse()
      const handledGet = await handleMeshModelServicesLocalManagerRoutes({
        method: 'GET',
        pathname: '/api/mesh/model-services',
        principal: { role: 'admin' } as never,
        response: getRes as never,
        service: fakeService,
      })
      expect(handledGet).toBe(true)
      expect(getRes.statusCode).toBe(200)
      const byService = getRes.json.byService as Record<
        string,
        { devices: { nodeId: string }[]; canProxyExport: boolean }
      >
      expect(byService['agent-plan']?.canProxyExport).toBe(true)
      expect(byService['agent-plan']?.devices.map(d => d.nodeId).sort()).toEqual([NODE_SELF, NODE_SANJIE].sort())
      expect(byService['fm-aiden']?.devices.map(d => d.nodeId)).toEqual([NODE_SANJIE])

      const postRes = createMockResponse()
      await handleMeshModelServicesLocalManagerRoutes({
        method: 'POST',
        pathname: '/api/mesh/model-services/devices',
        body: { serviceId: 'agent-plan', enabled: true, mode: 'selected-nodes', allowedNodeIds: [NODE_SANJIE] },
        principal: { role: 'admin' } as never,
        response: postRes as never,
        service: fakeService,
      })
      expect(postRes.statusCode).toBe(200)
      expect(postRes.json.proxySynced).toBe(true)
      expect(upsertExport).toHaveBeenCalledTimes(1)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })
})
