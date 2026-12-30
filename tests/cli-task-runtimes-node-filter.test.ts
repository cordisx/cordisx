import { access, mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Ajv2020 from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import { afterEach, describe, expect, test } from 'vitest'
import { startOwnerControlPlane } from '../packages/cli/src/cli/service-owner-web.js'
import { CordisXTaskCommandError, runTaskCommand, TASK_COMMAND_HELP } from '../packages/cli/src/cli/task-command.js'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import type {
  ControlPlanePlatformSource,
  ControlPlaneRuntimesListResultV1,
} from '../packages/cli/src/control-plane/index.js'
import { buildMeshNodeDescriptor, MeshIdentityStore } from '../packages/cli/src/mesh/identity-store.js'
import { MeshPeerRegistry } from '../packages/cli/src/mesh/peer-registry.js'
import { formatMeshProviderId } from '../packages/cli/src/mesh/protocol-v1.js'
import type { CordisXModelDescriptor, CordisXPlatformResult } from '../packages/cli/src/platform-contracts.js'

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

function okResult<Value>(value: Value): CordisXPlatformResult<Value> {
  return {
    contract: 'cordisx.platform-result/v1',
    schemaVersion: 1,
    ok: true,
    value,
  }
}

function modelDescriptor(
  providerId: string,
  modelId: string,
  label: string,
  features: readonly string[] = [],
): CordisXModelDescriptor {
  return {
    contract: 'cordisx.platform-model-descriptor/v1',
    schemaVersion: 1,
    ref: { providerId, modelId },
    label,
    isDefault: true,
    features,
  }
}

async function loadRuntimesSchemaValidator(): Promise<Ajv2020 | undefined> {
  const testDir = path.dirname(fileURLToPath(import.meta.url))
  const schemasDir = path.resolve(testDir, '../../cordisx-protocol/schemas')
  try {
    await access(path.join(schemasDir, 'control-plane-runtimes.v1.schema.json'))
  } catch {
    return undefined
  }
  const ajv = new Ajv2020({ strict: true, allErrors: true })
  addFormats(ajv)
  for (const file of ['control-plane-common.v1.schema.json', 'control-plane-runtimes.v1.schema.json']) {
    const raw = JSON.parse(await readFile(path.join(schemasDir, file), 'utf8')) as Record<string, unknown>
    ajv.addSchema(raw)
  }
  return ajv
}

async function registerPeer(
  registry: MeshPeerRegistry,
  meshId: string,
  displayName: string,
  endpointUrl: string,
): Promise<string> {
  const peerDir = await makeTempDir(`cx-peer-${displayName}-`)
  const peerIdentity = await new MeshIdentityStore(peerDir).init({ displayName })
  const res = await registry.upsertPeer(
    buildMeshNodeDescriptor({
      identity: peerIdentity,
      meshIdOverride: meshId,
      cordisxVersion: '1.3.5',
      endpoints: [{ transport: 'lan-http', url: endpointUrl, priority: 10 }],
      capabilities: {
        os: 'linux',
        arch: 'x64',
        hasDesktopUi: false,
        supportedTransports: ['lan-http'],
        installedRuntimes: [],
      },
      health: 'healthy',
    }),
  )
  expect(res.accepted).toBe(true)
  return peerIdentity.nodeId
}

describe('cordisx task runtimes --node filtering', () => {
  test('TASK_COMMAND_HELP documents --node on task runtimes', () => {
    expect(TASK_COMMAND_HELP).toContain('cordisx task runtimes [--node <all|local|nodeId|name>] [--json]')
  })

  test('filters targets, runtimes readiness, and sshWorkspaces for local, peer displayName, peer nodeId, all, and errors on offline/unknown peers', async () => {
    const homeDir = await makeTempDir('cx-runtimes-node-filter-')
    const configPath = path.join(homeDir, 'config.json')
    await ensureHomeConfig({ configPath })

    const selfIdentity = await new MeshIdentityStore(homeDir).init({ displayName: 'work-mac' })
    const registry = new MeshPeerRegistry(homeDir)
    await registry.open(selfIdentity.meshId)

    const gpuBoxNodeId = await registerPeer(registry, selfIdentity.meshId, 'gpu-box', 'http://192.168.1.20:19646')
    const buildLinuxNodeId = await registerPeer(
      registry,
      selfIdentity.meshId,
      'build-linux',
      'http://192.168.1.21:19646',
    )
    await registerPeer(registry, selfIdentity.meshId, 'offline-box', 'http://192.168.1.22:19646')

    const gpuCodexProvider = formatMeshProviderId(gpuBoxNodeId, 'openai')
    const gpuClaudeProvider = formatMeshProviderId(gpuBoxNodeId, 'acp-claude-code-default')
    const buildDshProvider = formatMeshProviderId(buildLinuxNodeId, 'acp-dsh-default')

    const allModels = [
      modelDescriptor('openai', 'gpt-5.4', 'GPT-5.4', ['reasoning-effort/medium', 'reasoning-effort/high']),
      modelDescriptor('acp-agy-default', 'gemini-2.5-pro', 'Gemini 2.5 Pro'),
      modelDescriptor('acp-aiden', 'aiden-default', 'Aiden Default'),
      modelDescriptor('ssh-devbox', 'gpt-5.4', 'GPT-5.4 SSH'),
      modelDescriptor(gpuCodexProvider, 'gpt-5.4', 'GPT-5.4 GPU', ['reasoning-effort/high']),
      modelDescriptor(gpuClaudeProvider, 'claude-sonnet-4-6', 'Claude Sonnet 4.6'),
      modelDescriptor(buildDshProvider, 'deepseek-reasoner', 'DeepSeek Reasoner'),
    ]

    const platform: ControlPlanePlatformSource = {
      listModels: async () => okResult(allModels),
      sshWorkspaceStatuses: () => ({
        workspaces: [
          {
            id: 'ssh-devbox',
            label: 'Dev Box',
            host: '10.0.0.5',
            port: 22,
            user: 'dev',
            cwd: '/srv/repo',
            modelProvider: 'openai',
            state: 'connected',
          },
        ],
      }),
      listRuntimeTargets: async () =>
        okResult({
          contract: 'cordisx.platform-runtime-model-catalog/v1',
          schemaVersion: 1,
          targets: [
            {
              runtimeId: 'codex',
              runtimeLabel: 'Codex',
              serviceId: 'openai',
              serviceLabel: 'OpenAI',
              model: allModels[0]!,
            },
            {
              runtimeId: 'agy',
              runtimeLabel: 'AGY',
              serviceId: 'agy-default',
              serviceLabel: 'AGY Default',
              model: allModels[1]!,
            },
            {
              runtimeId: 'aiden',
              runtimeLabel: 'Aiden',
              serviceId: 'aiden',
              serviceLabel: 'Aiden',
              model: allModels[2]!,
            },
            {
              runtimeId: 'codex',
              runtimeLabel: 'Codex',
              serviceId: 'ssh-devbox',
              serviceLabel: 'Dev Box',
              workspace: { kind: 'ssh', cwd: '/srv/repo' },
              model: allModels[3]!,
            },
            {
              runtimeId: 'codex',
              runtimeLabel: 'Codex',
              serviceId: 'openai',
              serviceLabel: 'gpu-box · OpenAI',
              model: allModels[4]!,
            },
            {
              runtimeId: 'claude-code',
              runtimeLabel: 'Claude Code',
              serviceId: 'claude-code-default',
              serviceLabel: 'gpu-box · Claude Code',
              model: allModels[5]!,
            },
            {
              runtimeId: 'dsh',
              runtimeLabel: 'DSH',
              serviceId: 'dsh-default',
              serviceLabel: 'build-linux · DSH',
              model: allModels[6]!,
            },
          ],
        }),
      listTasks: async () =>
        okResult({
          contract: 'cordisx.platform-session-page/v1',
          schemaVersion: 1,
          sessions: [],
        }),
      readTask: async () => {
        throw new Error('not used')
      },
      createTask: async () => {
        throw new Error('not used')
      },
      submitTurn: async () => {
        throw new Error('not used')
      },
      controlTask: async () => {
        throw new Error('not used')
      },
      controlTurn: async () => {
        throw new Error('not used')
      },
    }

    const env = {
      ...process.env,
      HOME: homeDir,
      CORDISX_HOME: homeDir,
      CORDISX_AIDEN_EXECUTABLE: '/nonexistent/aiden',
    }

    const ownerCp = await startOwnerControlPlane({
      homeDir,
      configPath,
      appId: 'codex',
      profileId: 'default',
      generation: 'gen-runtimes-node-filter',
      environment: env,
      platform: () => platform,
      pluginManagement: () => undefined,
    })

    const ajv = await loadRuntimesSchemaValidator()
    const validateRuntimes = ajv?.getSchema(
      'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/control-plane-runtimes.v1.schema.json',
    )

    const execRuntimesJson = async (extraArgs: readonly string[]) => {
      const out: string[] = []
      await runTaskCommand(['runtimes', ...extraArgs, '--json'], {
        env,
        stdout: line => out.push(line),
      })
      const parsed = JSON.parse(out.join('\n')) as ControlPlaneRuntimesListResultV1
      if (validateRuntimes) {
        expect(validateRuntimes(parsed)).toBe(true)
      }
      return parsed
    }

    try {
      // 1. --node local: keeps non-mesh targets (including local aiden & ssh-devbox) and local sshWorkspaces
      const localJson = await execRuntimesJson(['--node', 'local'])
      expect(localJson.targets.map(t => t.providerId)).toEqual([
        'openai',
        'acp-agy-default',
        'acp-aiden',
        'ssh-devbox',
      ])
      expect(localJson.sshWorkspaces.map(w => w.id)).toEqual(['ssh-devbox'])
      expect(localJson.runtimes.filter(r => r.state === 'ready').map(r => r.runtimeId)).toEqual([
        'codex',
        'agy',
        'aiden',
      ])
      expect(localJson.runtimes.find(r => r.runtimeId === 'claude-code')).toMatchObject({
        state: 'unavailable',
        diagnostic: expect.stringContaining('local'),
      })
      expect(localJson.runtimes.find(r => r.runtimeId === 'dsh')).toMatchObject({
        state: 'unavailable',
        diagnostic: expect.stringContaining('local'),
      })

      // Text output for --node local excludes mesh: providers and reflects local readiness
      const localText: string[] = []
      await runTaskCommand(['runtimes', '--node', 'local'], {
        env,
        stdout: line => localText.push(line),
      })
      const localTextJoined = localText.join('\n')
      expect(localTextJoined).toContain('provider=openai')
      expect(localTextJoined).toContain('provider=acp-aiden')
      expect(localTextJoined).not.toContain('provider=mesh:')
      expect(localTextJoined).toContain('claude-code  Claude Code  [unavailable]')

      // 2. --node <peerDisplayName> (case-insensitive): keeps only matching mesh:<nodeId>:* targets & clears sshWorkspaces
      const peerByName = await execRuntimesJson(['--node', 'GPU-BOX'])
      expect(peerByName.targets.map(t => t.providerId)).toEqual([gpuCodexProvider, gpuClaudeProvider])
      expect(peerByName.sshWorkspaces).toEqual([])
      expect(peerByName.runtimes.filter(r => r.state === 'ready').map(r => r.runtimeId)).toEqual([
        'codex',
        'claude-code',
      ])
      expect(peerByName.runtimes.find(r => r.runtimeId === 'agy')).toMatchObject({
        state: 'unavailable',
        diagnostic: expect.stringContaining('GPU-BOX'),
      })
      expect(peerByName.runtimes.find(r => r.runtimeId === 'aiden')).toMatchObject({
        state: 'unavailable',
        diagnostic: expect.stringContaining('GPU-BOX'),
      })

      // Text output for --node gpu-box prints only gpu-box targets
      const peerText: string[] = []
      await runTaskCommand(['runtimes', '--node', 'gpu-box'], {
        env,
        stdout: line => peerText.push(line),
      })
      const peerTextJoined = peerText.join('\n')
      expect(peerTextJoined).toContain(`provider=${gpuCodexProvider}`)
      expect(peerTextJoined).toContain(`provider=${gpuClaudeProvider}`)
      expect(peerTextJoined).not.toContain('provider=openai')
      expect(peerTextJoined).not.toContain(`provider=${buildDshProvider}`)

      // 3. --node <nodeId>: matches peer by exact node ID
      const peerById = await execRuntimesJson(['--node', buildLinuxNodeId])
      expect(peerById.targets.map(t => t.providerId)).toEqual([buildDshProvider])
      expect(peerById.sshWorkspaces).toEqual([])
      expect(peerById.runtimes.filter(r => r.state === 'ready').map(r => r.runtimeId)).toEqual(['dsh'])
      expect(peerById.runtimes.find(r => r.runtimeId === 'codex')?.state).toBe('unavailable')

      // 4. --node all: returns complete fleet catalog (local + all peers + sshWorkspaces)
      const allJson = await execRuntimesJson(['--node', 'all'])
      expect(allJson.targets.map(t => t.providerId)).toEqual([
        'openai',
        'acp-agy-default',
        'acp-aiden',
        'ssh-devbox',
        gpuCodexProvider,
        gpuClaudeProvider,
        buildDshProvider,
      ])
      expect(allJson.sshWorkspaces.map(w => w.id)).toEqual(['ssh-devbox'])
      expect(allJson.runtimes.every(r => r.state === 'ready')).toBe(true)

      // 5. Offline known peer: fails cleanly with retryable provider-unavailable
      const offlineOut: string[] = []
      await expect(
        runTaskCommand(['runtimes', '--node', 'offline-box', '--json'], {
          env,
          stdout: line => offlineOut.push(line),
        }),
      ).rejects.toThrow(CordisXTaskCommandError)
      expect(JSON.parse(offlineOut.join('\n'))).toMatchObject({
        ok: false,
        error: {
          code: 'provider-unavailable',
          retryable: true,
          message: expect.stringContaining('offline-box'),
        },
      })

      // 6. Unknown peer name: fails cleanly with provider-unavailable
      const unknownOut: string[] = []
      await expect(
        runTaskCommand(['runtimes', '--node', 'ghost-server', '--json'], {
          env,
          stdout: line => unknownOut.push(line),
        }),
      ).rejects.toThrow(CordisXTaskCommandError)
      expect(JSON.parse(unknownOut.join('\n'))).toMatchObject({
        ok: false,
        error: {
          code: 'provider-unavailable',
          message: expect.stringContaining('ghost-server'),
        },
      })
    } finally {
      await ownerCp.close()
    }
  })
})
