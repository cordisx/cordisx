import { describe, expect, it, vi } from 'vitest'
import {
  createTerminalProviderAuthority,
  parseTerminalProviderRequest,
} from '../packages/cli/src/launcher/terminal-provider.js'
import { parseTerminalCli } from '../packages/cli/src/cli/terminal-parse.js'
import { terminalCodexArguments } from '../packages/cli/src/cli/terminal-command.js'
import type { NativeManagedGatewayConnectionSession } from '../packages/cli/src/launcher/managed-service-native-connection.js'

function fixture(
  startup?: Parameters<typeof createTerminalProviderAuthority>[0]['startup'],
  origin = 'http://127.0.0.1:54321',
) {
  let generation = 'generation-one', clock = 1000, modelAvailable = true
  const dispose = vi.fn()
  const releaseCredential = vi.fn()
  const resolve = vi.fn((): NativeManagedGatewayConnectionSession => ({
    value: {
      service: { pluginId: 'test-plugin', serviceId: 'gateway', generation },
      endpoint: {
        origin,
        apiPath: '/v1',
        auth: { scheme: 'bearer', token: 'HOST_ONLY_TOKEN' },
      },
      models: {
        generation: 'model-one',
        defaultAlias: 'alias',
        aliases: [{ alias: 'alias', gatewayModelId: 'model-one' }],
      },
      cleanup: { authorityId: 'host-only' },
    },
    dispose,
  }))
  const prepare = vi.fn(async () => ({
    scheme: 'bearer' as const,
    serviceGeneration: generation,
    auth: {
      command: process.execPath,
      args: ['/private/helper.mjs', '/private/socket', 'opaque-handle'],
      cwd: '/private',
      timeout_ms: 5000,
      refresh_interval_ms: 200,
    },
    dispose: releaseCredential,
  }))
  const authority = createTerminalProviderAuthority({
    ...(startup === undefined ? {} : { startup }),
    catalog: async () => [{
      providerId: 'plugin-provider',
      pluginId: 'test-plugin',
      models: modelAvailable
        ? [
          { id: 'model-one', label: 'One', aliases: ['alias'] },
        ]
        : [],
    }],
    owns: id => id === 'plugin-provider',
    resolve,
    credentials: { prepare, close: async () => undefined },
    now: () => clock,
  })
  return {
    authority,
    prepare,
    releaseCredential,
    resolve,
    dispose,
    change: () => {
      generation = 'generation-two'
    },
    removeModel: () => {
      modelAvailable = false
    },
    expire: () => {
      clock += 60_001
    },
  }
}

describe('terminal provider lifecycle', () => {
  it('attests the service generation independently of individual leases', async () => {
    const f = fixture()
    try {
      const request = { kind: 'prepare' as const, providerId: 'plugin-provider', model: 'model-one' }
      const first = await f.authority.request(request)
      const second = await f.authority.request(request)
      if (first.kind !== 'prepared' || second.kind !== 'prepared') throw new Error('not prepared')
      expect(first.leaseId).not.toBe(second.leaseId)
      expect(first.serviceFingerprint).toMatch(/^[0-9a-f]{64}$/u)
      expect(second.serviceFingerprint).toBe(first.serviceFingerprint)
      f.change()
      const next = await f.authority.request(request)
      if (next.kind !== 'prepared') throw new Error('not prepared')
      expect(next.serviceFingerprint).not.toBe(first.serviceFingerprint)
      await expect(f.authority.request({ kind: 'renew', leaseId: first.leaseId })).rejects.toThrow()
    } finally {
      f.authority.close()
    }
  })

  it('uses a current Host-owned selection without plugin aliases and retires a stale lease', async () => {
    let current = true
    let invalidateDuringPreparation = false
    const release = vi.fn()
    const authority = createTerminalProviderAuthority({
      owns: id => id === 'host-provider',
      catalog: async () => [{
        providerId: 'host-provider',
        pluginId: 'cordisx-host',
        models: [{ id: 'model-one', label: 'One', aliases: [] }],
      }],
      resolve: () => ({
        value: {
          service: { pluginId: 'cordisx-host', serviceId: 'one', generation: 'scope' },
          endpoint: { origin: 'https://fixture.invalid', apiPath: '/v1', auth: { scheme: 'none' } },
          models: { generation: 'revision', defaultAlias: '', aliases: [] },
          cleanup: { authorityId: 'fixture' },
        },
        dispose() {},
      }),
      currentHostConnection: (providerId, model, connection) =>
        current && providerId === 'host-provider' && model === 'model-one'
        && connection.value.service.generation === 'scope',
      credentials: {
        prepare: async () => {
          if (invalidateDuringPreparation) current = false
          return { scheme: 'none', serviceGeneration: 'scope', dispose: release }
        },
        close: async () => {},
      },
    })
    try {
      const lease = await authority.request({ kind: 'prepare', providerId: 'host-provider', model: 'model-one' })
      if (lease.kind !== 'prepared') throw new Error('provider was not prepared')
      current = false
      await expect(authority.request({ kind: 'renew', leaseId: lease.leaseId })).rejects.toThrow('generation or model')
      expect(release).toHaveBeenCalledOnce()
      current = true
      invalidateDuringPreparation = true
      await expect(
        authority.request({ kind: 'prepare', providerId: 'host-provider', model: 'model-one' }),
      ).rejects.toThrow('generation or model')
      expect(release).toHaveBeenCalledTimes(2)
    } finally {
      authority.close()
    }
  })

  it('leases loopback gateways to Claude without putting bearer credentials in the response', async () => {
    const dispose = vi.fn()
    const authority = createTerminalProviderAuthority({
      owns: id => id === 'aiden',
      catalog: async () => [{
        providerId: 'aiden',
        pluginId: 'aiden',
        models: [{ id: 'gpt-model', label: 'GPT', aliases: [] }],
      }],
      resolve: () => ({
        value: {
          service: { pluginId: 'aiden', serviceId: 'gateway', generation: 'one' },
          endpoint: { origin: 'http://127.0.0.1:54321', apiPath: '/v1', auth: { scheme: 'none' } },
          models: {
            generation: 'one',
            defaultAlias: 'gpt-model',
            aliases: [{ alias: 'gpt-model', gatewayModelId: 'gpt-model' }],
          },
          cleanup: { authorityId: 'test' },
        },
        dispose() {},
      }),
      credentials: {
        prepare: async () => ({ scheme: 'none', serviceGeneration: 'one', dispose }),
        close: async () => {},
      },
    })
    try {
      const result = await authority.request({
        kind: 'prepare',
        providerId: 'aiden',
        model: 'gpt-model',
        client: 'claude-code',
      })
      expect(result).toMatchObject({ kind: 'prepared', anthropicBaseUrl: 'http://127.0.0.1:54321' })
    } finally {
      authority.close()
    }
    expect(dispose).toHaveBeenCalledOnce()
    const bearer = fixture()
    try {
      const result = await bearer.authority.request({
        kind: 'prepare',
        providerId: 'plugin-provider',
        model: 'model-one',
        client: 'claude-code',
      })
      expect(result).toMatchObject({ kind: 'prepared', anthropicBaseUrl: 'http://127.0.0.1:54321' })
      expect(JSON.stringify(result)).not.toContain('HOST_ONLY_TOKEN')
      if (result.kind !== 'prepared') throw new Error('provider was not prepared')
      await bearer.authority.request({ kind: 'release', leaseId: result.leaseId })
      expect(bearer.releaseCredential).toHaveBeenCalledOnce()
    } finally {
      bearer.authority.close()
    }
  })
  it('lists without acquiring credentials and revokes only the selected launch on release', async () => {
    const f = fixture()
    try {
      expect(await f.authority.request({ kind: 'list' })).toMatchObject({
        kind: 'list',
        providers: [{ managed: true }],
      })
      expect(f.prepare).not.toHaveBeenCalled()
      const first = await f.authority.request({ kind: 'prepare', providerId: 'plugin-provider', model: 'model-one' })
      const second = await f.authority.request({ kind: 'prepare', providerId: 'plugin-provider', model: 'model-one' })
      if (first.kind !== 'prepared' || second.kind !== 'prepared') throw new Error('not prepared')
      expect(JSON.stringify(first)).not.toContain('HOST_ONLY_TOKEN')
      expect(first.provider).toMatchObject({ wire_api: 'responses', auth: { command: process.execPath } })
      await f.authority.request({ kind: 'release', leaseId: first.leaseId })
      await f.authority.request({ kind: 'release', leaseId: first.leaseId })
      expect(f.releaseCredential).toHaveBeenCalledTimes(1)
      expect(await f.authority.request({ kind: 'renew', leaseId: second.leaseId })).toEqual({ kind: 'renewed' })
    } finally {
      f.authority.close()
    }
    expect(f.releaseCredential).toHaveBeenCalledTimes(2)
  })

  it('does not supply a Claude credential helper for a remote managed gateway', async () => {
    const f = fixture(undefined, 'https://gateway.example.test')
    try {
      await expect(f.authority.request({
        kind: 'prepare',
        providerId: 'plugin-provider',
        model: 'model-one',
        client: 'claude-code',
      })).rejects.toThrow('not a local Claude Code endpoint')
      expect(f.releaseCredential).toHaveBeenCalledOnce()
    } finally {
      f.authority.close()
    }
  })

  it('reserves logout only after the affected terminal lease retires', async () => {
    const f = fixture()
    try {
      const lease = await f.authority.request({ kind: 'prepare', providerId: 'plugin-provider', model: 'model-one' })
      if (lease.kind !== 'prepared') throw new Error('provider was not prepared')
      expect(f.authority.reserveForService({ pluginId: 'test-plugin', serviceId: 'gateway' })).toBeUndefined()
      const other = f.authority.reserveForService({ pluginId: 'other', serviceId: 'gateway' })!
      expect(other.isCurrent()).toBe(true)
      await expect(f.authority.request({ kind: 'prepare', providerId: 'plugin-provider', model: 'model-one' }))
        .rejects.toThrow('coordinating')
      expect(other.release()).toBe(true)
      await f.authority.request({ kind: 'release', leaseId: lease.leaseId })
      const own = f.authority.reserveForService({ pluginId: 'test-plugin', serviceId: 'gateway' })!
      own.fence()
      expect(own.release()).toBe(false)
      await expect(f.authority.request({ kind: 'prepare', providerId: 'plugin-provider', model: 'model-one' }))
        .rejects.toThrow('coordinating')
    } finally {
      f.authority.close()
    }
  })

  it('protects an affected plugin while allowing an unrelated terminal lease to continue', async () => {
    const f = fixture()
    try {
      const lease = await f.authority.request({ kind: 'prepare', providerId: 'plugin-provider', model: 'model-one' })
      if (lease.kind !== 'prepared') throw new Error('provider was not prepared')
      expect(f.authority.reserveForLifecycle(['test-plugin'])).toBeUndefined()
      const unrelated = f.authority.reserveForLifecycle(['other-plugin'])!
      expect(await f.authority.request({ kind: 'renew', leaseId: lease.leaseId })).toEqual({ kind: 'renewed' })
      await expect(f.authority.request({ kind: 'prepare', providerId: 'plugin-provider', model: 'model-one' }))
        .rejects.toThrow('coordinating')
      expect(unrelated.release()).toBe(true)
      await f.authority.request({ kind: 'release', leaseId: lease.leaseId })
      expect(f.authority.reserveForLifecycle(['test-plugin'])?.release()).toBe(true)
    } finally {
      f.authority.close()
    }
  })

  it('does not reserve a service while a terminal credential is being prepared', async () => {
    const f = fixture()
    let finish!: () => void
    const blocked = new Promise<void>(resolve => {
      finish = resolve
    })
    const original = f.prepare.getMockImplementation()!
    f.prepare.mockImplementation(async () => {
      await blocked
      return await original()
    })
    const preparing = f.authority.request({ kind: 'prepare', providerId: 'plugin-provider', model: 'model-one' })
    try {
      await vi.waitFor(() => expect(f.prepare).toHaveBeenCalledOnce())
      expect(f.authority.reserveForService({ pluginId: 'test-plugin', serviceId: 'gateway' })).toBeUndefined()
      expect(f.authority.reserveForLifecycle(['test-plugin'])).toBeUndefined()
      finish()
      const lease = await preparing
      if (lease.kind !== 'prepared') throw new Error('provider was not prepared')
      await f.authority.request({ kind: 'release', leaseId: lease.leaseId })
      expect(f.authority.reserveForService({ pluginId: 'test-plugin', serviceId: 'gateway' })?.release()).toBe(true)
    } finally {
      finish()
      f.authority.close()
    }
  })

  it('rejects unknown models before credentials and revokes on generation replacement', async () => {
    const f = fixture()
    try {
      await expect(f.authority.request({ kind: 'prepare', providerId: 'plugin-provider', model: 'wrong' })).rejects
        .toThrow('Unknown')
      expect(f.prepare).not.toHaveBeenCalled()
      const result = await f.authority.request({ kind: 'prepare', providerId: 'plugin-provider', model: 'model-one' })
      if (result.kind !== 'prepared') throw new Error('not prepared')
      f.change()
      await expect(f.authority.request({ kind: 'renew', leaseId: result.leaseId })).rejects.toThrow('generation')
      expect(f.releaseCredential).toHaveBeenCalledOnce()
    } finally {
      f.authority.close()
    }
  })

  it('rejects lease renewal when the selected model was removed from the owner catalog', async () => {
    const f = fixture()
    try {
      const result = await f.authority.request({ kind: 'prepare', providerId: 'plugin-provider', model: 'model-one' })
      if (result.kind !== 'prepared') throw new Error('not prepared')
      f.removeModel()
      await expect(f.authority.request({ kind: 'renew', leaseId: result.leaseId })).rejects.toThrow('Unknown')
      expect(f.releaseCredential).toHaveBeenCalledOnce()
    } finally {
      f.authority.close()
    }
  })

  it('expires orphaned launches and refuses mutations after Host retirement', async () => {
    const f = fixture()
    const result = await f.authority.request({ kind: 'prepare', providerId: 'plugin-provider', model: 'model-one' })
    if (result.kind !== 'prepared') throw new Error('not prepared')
    f.expire()
    await expect(f.authority.request({ kind: 'renew', leaseId: result.leaseId })).rejects.toThrow('expired')
    expect(f.releaseCredential).toHaveBeenCalledOnce()
    f.authority.close()
    await expect(f.authority.request({ kind: 'list' })).rejects.toThrow('retired')
  })
})

describe('terminal argument boundaries', () => {
  it('preserves native provider commands and keeps CordisX profile distinct from Codex profile', () => {
    const invocation = parseTerminalCli(['cli', '--profile', 'work', '--', '--profile', 'review', 'resume', '--last'])
    expect(invocation.profile).toBe('work')
    expect(terminalCodexArguments(invocation)).toEqual(['--profile', 'review', 'resume', '--last'])
  })

  it.each([
    ['--model', 'other'],
    ['-mother'],
    ['--config', 'model_provider="other"'],
    ['-cmodel="other"'],
    ['--config=model_providers."other"={name="Other"}'],
    ['--remote', 'unix://'],
    ['--config', "'model' = 'other'"],
  ])('rejects selected-provider overrides %j', (...args) => {
    const invocation = parseTerminalCli(['cli', '--service', 'selected', '--model', 'chosen', '--', ...args])
    expect(() =>
      terminalCodexArguments(invocation, {
        kind: 'prepared',
        leaseId: 'lease',
        providerId: 'selected',
        model: 'chosen',
        provider: {},
      })
    ).toThrow('override')
  })

  it('serializes TOML values without invoking a shell and places configuration before exec input', () => {
    const invocation = parseTerminalCli([
      'cli',
      '--service',
      'selected',
      '--model',
      'chosen',
      '--',
      'exec',
      'literal `$(text)`',
    ])
    const args = terminalCodexArguments(invocation, {
      kind: 'prepared',
      leaseId: 'lease',
      providerId: 'selected',
      model: 'chosen',
      provider: {
        name: 'Provider',
        wire_api: 'responses',
        auth: { command: '/path with spaces/node', args: ['a\\b', '"quoted"'], timeout_ms: 5000 },
      },
    }, '/path/prompt.md')
    expect(args.slice(-2)).toEqual(['exec', 'literal `$(text)`'])
    expect(args).toContain('model_instructions_file="/path/prompt.md"')
    expect(args.join(' ')).not.toContain('HOST_ONLY_TOKEN')
  })

  it.each([
    ['cli', '--service', 'one'],
    ['cli', '--list', '--', 'exec'],
    ['cli', '--profile', '../other'],
    ['cli', '--model', 'one'],
    ['cli', '--service', 'a', '--service', 'b'],
  ])('rejects invalid selection %j', (...args) => expect(() => parseTerminalCli(args)).toThrow())

  it('validates the RPC operation fields rather than trusting an asserted TypeScript type', () => {
    expect(() => parseTerminalProviderRequest({ kind: 'list', token: 'spoof' })).toThrow()
    expect(() => parseTerminalProviderRequest({ kind: 'prepare', providerId: 'ok', model: 'bad\nmodel' })).toThrow()
  })
})

it('waits once per caller before acquiring independent terminal credentials', async () => {
  let ready!: () => void
  const prepared = new Promise<void>(resolve => {
    ready = resolve
  })
  const f = fixture({
    availability: () => ({ available: false, reason: 'preparing' }),
    wait: async () => {
      await prepared
      return { status: 'ready' }
    },
  })
  try {
    const a = f.authority.request({ kind: 'prepare', providerId: 'plugin-provider', model: 'model-one' })
    const b = f.authority.request({ kind: 'prepare', providerId: 'plugin-provider', model: 'model-one' })
    expect(f.prepare).not.toHaveBeenCalled()
    ready()
    const [first, second] = await Promise.all([a, b])
    expect(first.kind).toBe('prepared')
    expect(second.kind).toBe('prepared')
    if (first.kind === 'prepared' && second.kind === 'prepared') expect(first.leaseId).not.toBe(second.leaseId)
    expect(f.prepare).toHaveBeenCalledTimes(2)
  } finally {
    f.authority.close()
  }
})

it('returns a typed authentication outcome without acquiring a credential', async () => {
  const f = fixture({
    availability: () => ({ available: false, reason: 'authentication-required' }),
    wait: async () => ({
      status: 'unavailable',
      target: { pluginId: 'test', capabilityId: 'models' },
      reason: 'authentication-required',
    }),
  })
  try {
    expect(await f.authority.request({ kind: 'prepare', providerId: 'plugin-provider', model: 'model-one' }))
      .toMatchObject({ kind: 'unavailable', startup: { reason: 'authentication-required' } })
    expect(f.prepare).not.toHaveBeenCalled()
    expect(f.resolve).not.toHaveBeenCalled()
  } finally {
    f.authority.close()
  }
})

it('cancels one terminal waiter without cancelling the other or minting an early lease', async () => {
  const pending = new Map<AbortSignal, () => void>()
  const f = fixture({
    availability: () => ({ available: false, reason: 'preparing' }),
    wait: async (_provider, _model, signal) =>
      await new Promise(resolve => {
        const done = () => {
          pending.delete(signal!)
          resolve({ status: 'ready' })
        }
        pending.set(signal!, done)
        signal!.addEventListener('abort', () => {
          pending.delete(signal!)
          resolve({ status: 'cancelled' })
        }, { once: true })
      }),
  })
  try {
    const first = f.authority.request({
      kind: 'prepare',
      providerId: 'plugin-provider',
      model: 'model-one',
      waiterId: 'first',
    })
    const second = f.authority.request({
      kind: 'prepare',
      providerId: 'plugin-provider',
      model: 'model-one',
      waiterId: 'second',
    })
    await f.authority.request({ kind: 'cancel-wait', waiterId: 'first' })
    expect(await first).toMatchObject({ kind: 'unavailable', startup: { status: 'cancelled' } })
    expect(f.prepare).not.toHaveBeenCalled()
    expect(pending.size).toBe(1)
    for (const done of [...pending.values()]) done()
    expect(await second).toMatchObject({ kind: 'prepared' })
    expect(f.prepare).toHaveBeenCalledOnce()
  } finally {
    f.authority.close()
  }
})

it.each(['cancel', 'close'] as const)('disposes a late credential when %s happens after readiness', async action => {
  const f = fixture({ availability: () => ({ available: true }), wait: async () => ({ status: 'ready' }) })
  const makeCredential = f.prepare.getMockImplementation()!
  let entered!: () => void
  const started = new Promise<void>(resolve => {
    entered = resolve
  })
  let release!: () => void
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  f.prepare.mockImplementation(async () => {
    entered()
    await gate
    return await makeCredential()
  })
  const pending = f.authority.request({
    kind: 'prepare',
    providerId: 'plugin-provider',
    model: 'model-one',
    waiterId: 'late',
  })
  await started
  if (action === 'cancel') await f.authority.request({ kind: 'cancel-wait', waiterId: 'late' })
  else f.authority.close()
  release()
  expect(await pending).toMatchObject({ kind: 'unavailable', startup: { status: 'cancelled' } })
  expect(f.releaseCredential).toHaveBeenCalledOnce()
  f.authority.close()
  expect(f.releaseCredential).toHaveBeenCalledOnce()
})

it('cancel-wait retires a lease whose prepared response was lost', async () => {
  const f = fixture()
  try {
    const prepared = await f.authority.request({
      kind: 'prepare',
      providerId: 'plugin-provider',
      model: 'model-one',
      waiterId: 'lost',
    })
    expect(prepared.kind).toBe('prepared')
    await f.authority.request({ kind: 'cancel-wait', waiterId: 'lost' })
    expect(f.releaseCredential).toHaveBeenCalledOnce()
    if (prepared.kind === 'prepared') {
      await expect(f.authority.request({ kind: 'renew', leaseId: prepared.leaseId })).rejects.toThrow('expired')
    }
  } finally {
    f.authority.close()
  }
})
