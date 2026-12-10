import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { createServiceCodexPlatform } from '../packages/cli/src/cli/service-codex-platform.js'
import { localPlatformRuntime } from '../packages/cli/src/providers/local-acp-provider.js'
import { acquireAcpOwner, platformAcpConfiguration } from '../packages/cli/src/providers/local-acp-owner.js'
import { retainedLocalAcpRuntimes } from '../packages/cli/src/providers/local-acp-retained.js'
import { ChannelAcpWorker } from '../packages/cli/src/launcher/channel-acp-worker.js'

vi.mock('../packages/cli/src/cli/terminal-client-check.js', () => ({
  checkTerminalClient: async () => '/synthetic-runtime',
}))
vi.mock('../packages/cli/src/cli/terminal-agy-policy.js', () => ({
  assertAgyGatewayPolicy: vi.fn(async () => {}),
}))
vi.mock('../packages/cli/src/launcher/channel-agy-native.js', async importOriginal => ({
  ...await importOriginal<typeof import('../packages/cli/src/launcher/channel-agy-native.js')>(),
  probeAgyNativeModels: async () => ({
    models: [{ id: 'agy-model', label: 'AGY Model' }],
    defaultModelId: 'agy-model',
  }),
}))

it('does not pass ambient configured MCP servers to Platform runtime sessions', () => {
  const original = {
    ...createDefaultHomeConfig(),
    mcp: { servers: { example: { type: 'http' as const, url: 'https://example.invalid' } } },
  }
  expect(platformAcpConfiguration(original).mcp).toBeUndefined()
  expect(original.mcp.servers.example.url).toBe('https://example.invalid')
})

it('exposes each runtime with its compatible configured model service and no credentials', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-platform-catalog-'))
  const configPath = path.join(root, 'config.json')
  const config = {
    ...createDefaultHomeConfig(),
    providers: [
      {
        id: 'responses',
        kind: 'model-service',
        displayName: 'Responses service',
        baseUrl: 'https://fixture.invalid/v1',
        apiKeyEnv: 'RESPONSES_KEY',
        protocols: ['openai-responses'],
        models: { codex: ['response-model'] },
      },
      {
        id: 'anthropic',
        kind: 'model-service',
        displayName: 'Anthropic service',
        baseUrl: 'https://fixture.invalid/v1',
        apiKeyEnv: 'ANTHROPIC_KEY',
        protocols: ['anthropic-messages'],
        models: { claude: ['claude-model'] },
      },
      {
        id: 'genai',
        kind: 'model-service',
        displayName: 'GenAI service',
        baseUrl: 'https://fixture.invalid/v1beta',
        apiKeyEnv: 'GENAI_KEY',
        protocols: ['google-generative-ai'],
        models: { agy: ['gemini-fixture'] },
      },
      {
        id: 'openai-chat-only',
        kind: 'model-service',
        displayName: 'AGY CLI-only gateway',
        baseUrl: 'https://fixture.invalid/v1',
        apiKeyEnv: 'GENAI_KEY',
        protocols: ['openai-completions'],
        models: { agy: ['cli-model'] },
      },
      {
        id: 'missing-key',
        kind: 'model-service',
        displayName: 'No key',
        baseUrl: 'https://fixture.invalid/v1',
        apiKeyEnv: 'MISSING_KEY',
        protocols: ['openai-responses'],
        models: { codex: ['unavailable-model'] },
      },
    ],
    environmentVariables: [
      { name: 'RESPONSES_KEY', value: 'synthetic-private-key', enabled: true },
      { name: 'GENAI_KEY', value: 'synthetic-private-key', enabled: true },
      { name: 'ANTHROPIC_KEY', value: 'synthetic-private-key', enabled: true },
    ],
  }
  await writeFile(configPath, JSON.stringify(config))
  const platform = createServiceCodexPlatform({
    backend: { models: async () => ({ providers: [] }), nativeRequest: vi.fn() as never },
    stateDirectory: root,
    generation: 'catalog-test',
    localRuntime: localPlatformRuntime('profile', configPath, root),
    localRuntimeConfigPath: configPath,
    localRuntimeEnvironment: process.env,
  })
  try {
    const listed = await platform.listRuntimeTargets!()
    if (!listed.ok) throw Error('expected runtime catalog')
    const targets = listed.value.targets
    expect(targets).toEqual(expect.arrayContaining([
      expect.objectContaining({ runtimeId: 'agy', serviceId: 'native:agy' }),
      expect.objectContaining({ runtimeId: 'agy', serviceId: 'genai', serviceLabel: 'GenAI service' }),
      expect.objectContaining({
        runtimeId: 'agy',
        serviceId: 'openai-chat-only',
        serviceLabel: 'AGY CLI-only gateway',
      }),
      expect.objectContaining({ runtimeId: 'agy', serviceId: 'responses', serviceLabel: 'Responses service' }),
      expect.objectContaining({ runtimeId: 'agy', serviceId: 'anthropic', serviceLabel: 'Anthropic service' }),
      expect.objectContaining({ runtimeId: 'dsh', serviceId: 'responses', serviceLabel: 'Responses service' }),
      expect.objectContaining({ runtimeId: 'claude-code', serviceId: 'anthropic', serviceLabel: 'Anthropic service' }),
    ]))
    const scoped = await platform.withExactProviderGeneration!(
      'acp-agy-genai',
      adapter => adapter.listModels({ providerIds: ['acp-agy-genai'] }),
    )
    expect(scoped.ok && scoped.value.models.map(model => model.ref)).toEqual([
      { providerId: 'acp-agy-genai', modelId: 'gemini-fixture' },
    ])
    expect(targets.some(target => target.runtimeId === 'claude-code' && target.serviceId === 'responses')).toBe(false)
    expect(targets.some(target => target.serviceId === 'missing-key')).toBe(false)
    expect(new Set(targets.map(target => JSON.stringify(target.model.ref))).size).toBe(targets.length)
    expect(JSON.stringify(targets)).not.toContain('synthetic-private-key')
    await writeFile(
      configPath,
      JSON.stringify({ ...config, providers: config.providers.filter(p => p.id !== 'responses') }),
    )
    const updated = await platform.listRuntimeTargets!()
    expect(updated.ok && updated.value.targets.some(target => target.serviceId === 'responses')).toBe(false)
  } finally {
    await platform.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('keeps a removed service session readable after the Host restarts', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-retained-runtime-'))
  const configPath = path.join(root, 'config.json')
  const config = createDefaultHomeConfig()
  await writeFile(configPath, JSON.stringify(config))
  const localRuntime = localPlatformRuntime('profile', configPath, root)
  const stateDirectory = path.join(
    path.dirname(localRuntime.stateDirectory),
    `dsh-${createHash('sha256').update('removed-service').digest('hex').slice(0, 24)}`,
  )
  const owner = await acquireAcpOwner(stateDirectory, process.env, {
    runtime: 'dsh',
    providerId: 'removed-service',
    configPath,
  })
  const sessionId = `cx-acp-${randomUUID()}`
  await owner.store.mutate(state => {
    state.externalSessions ??= {}
    state.externalSessions[sessionId] = {
      id: sessionId,
      runtime: 'dsh',
      providerId: 'removed-service',
      model: 'former-model',
      cwd: root,
      nativeId: 'native-session',
      state: 'ready',
    }
  })
  await owner.release()
  const platform = createServiceCodexPlatform({
    backend: { models: async () => ({ providers: [] }), nativeRequest: vi.fn() as never },
    stateDirectory: root,
    generation: 'restart-test',
    localRuntime,
    localRuntimeConfigPath: configPath,
    localRuntimeEnvironment: process.env,
  })
  try {
    const ref = { providerId: 'acp-dsh-removed-service', remoteSessionId: sessionId }
    const read = await platform.readTask({ session: ref })
    expect(read.ok && read.value.ref).toEqual(ref)
    expect(read.ok && { id: read.value.runtimeId, label: read.value.runtimeLabel }).toEqual({ id: 'dsh', label: 'DSH' })
    const sessions = await platform.listTasks({})
    expect(sessions.ok && sessions.value.sessions.find(session => session.ref.remoteSessionId === sessionId))
      .toMatchObject({ runtimeId: 'dsh', runtimeLabel: 'DSH' })
    const catalog = await platform.listRuntimeTargets!()
    expect(catalog.ok && catalog.value.targets.some(target => target.serviceId === 'removed-service')).toBe(false)
  } finally {
    await platform.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('uses the service-owned managed gateway for a DSH session and withdraws removed models', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-platform-managed-runtime-'))
  const configPath = path.join(root, 'config.json')
  await writeFile(configPath, JSON.stringify(createDefaultHomeConfig()))
  let admitted = true
  const dispose = vi.fn()
  const connect = vi.fn(async (id: string, model: string) => {
    if (!admitted || id !== 'managed' || model !== 'model') throw Error('MODEL_SERVICE_UNAVAILABLE')
    return {
      baseUrl: 'http://127.0.0.1:12345/v1',
      headers: { authorization: 'Bearer synthetic-private-key' },
      protocols: ['openai-responses'],
      dispose,
    }
  })
  const start = vi.spyOn(ChannelAcpWorker, 'start').mockImplementation(async () =>
    ({
      create: async () => 'native-session',
      resume: async () => {},
      close: async () => {},
      transport: {
        request: async () => ({ stopReason: 'end_turn' }),
        notify: async () => {},
        closed: new Promise<void>(() => {}),
      },
    }) as unknown as ChannelAcpWorker
  )
  const platform = createServiceCodexPlatform({
    backend: { models: async () => ({ providers: [] }), nativeRequest: vi.fn() as never },
    stateDirectory: root,
    generation: 'managed-catalog-test',
    localRuntime: localPlatformRuntime('profile', configPath, root),
    localRuntimeConfigPath: configPath,
    localRuntimeEnvironment: process.env,
    managedRuntime: {
      owns: id => admitted && id === 'managed',
      catalog: async () =>
        admitted
          ? [
            { providerId: 'managed', title: 'Managed service', models: [{ id: 'model', label: 'Model' }] },
            { providerId: 'unadmitted', title: 'Unadmitted', models: [{ id: 'model', label: 'Model' }] },
          ]
          : [],
      connect,
    },
  })
  try {
    const listed = await platform.listRuntimeTargets!()
    if (!listed.ok) throw Error('expected runtime catalog')
    expect(listed.value.targets).toContainEqual(expect.objectContaining({
      runtimeId: 'dsh',
      serviceId: 'managed',
      serviceLabel: 'Managed service',
      model: expect.objectContaining({ ref: { providerId: 'acp-dsh-managed', modelId: 'model' } }),
    }))
    expect(listed.value.targets).toContainEqual(expect.objectContaining({
      runtimeId: 'agy',
      serviceId: 'managed',
      serviceLabel: 'Managed service',
      model: expect.objectContaining({ ref: { providerId: 'acp-agy-managed', modelId: 'model' } }),
    }))
    expect(listed.value.targets.some(target => target.serviceId === 'unadmitted')).toBe(false)
    expect(listed.value.targets.some(target => target.runtimeId === 'claude-code')).toBe(false)
    expect(JSON.stringify(listed)).not.toContain('synthetic-private-key')
    const created = await platform.createTask({ model: { providerId: 'acp-dsh-managed', modelId: 'model' }, cwd: root })
    expect(created.ok).toBe(true)
    const createdAgy = await platform.createTask({
      model: { providerId: 'acp-agy-managed', modelId: 'model' },
      cwd: root,
    })
    expect(createdAgy.ok).toBe(true)
    expect(connect).toHaveBeenCalledWith('managed', 'model', expect.any(AbortSignal))
    expect(start).toHaveBeenCalledTimes(2)
    admitted = false
    const updated = await platform.listRuntimeTargets!()
    expect(updated.ok && updated.value.targets.some(target => target.serviceId === 'managed')).toBe(false)
    if (!created.ok) throw Error('expected managed session')
    expect((await platform.readTask({ session: created.value.ref })).ok).toBe(true)
    expect((await platform.createTask({ model: { providerId: 'acp-dsh-managed', modelId: 'model' }, cwd: root })).ok)
      .toBe(false)
    expect((await platform.createTask({ model: { providerId: 'acp-agy-managed', modelId: 'model' }, cwd: root })).ok)
      .toBe(false)
  } finally {
    await platform.close()
    start.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
  expect(dispose).toHaveBeenCalled()
})

it('does not adopt malformed, mismatched or symlinked runtime stores', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-retained-invalid-'))
  try {
    await mkdir(path.join(root, 'dsh-000000000000000000000000'))
    await writeFile(path.join(root, 'dsh-000000000000000000000000', 'sessions.json'), '{broken')
    await mkdir(path.join(root, 'claude-code-000000000000000000000000'))
    await writeFile(
      path.join(root, 'claude-code-000000000000000000000000', 'sessions.json'),
      JSON.stringify({
        contract: 'cordisx.channel-conversation-store/v1',
        schemaVersion: 5,
        externalSessions: {
          [`cx-acp-${randomUUID()}`]: { providerId: 'unrelated' },
        },
      }),
    )
    await symlink(path.join(root, 'dsh-000000000000000000000000'), path.join(root, 'dsh-111111111111111111111111'))
    expect(await retainedLocalAcpRuntimes({ root, configPath: path.join(root, 'config.json') })).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
