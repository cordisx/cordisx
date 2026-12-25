import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { AGY_NATIVE_PROVIDER } from '../packages/cli/src/launcher/channel-agy-native.js'
import { ChannelAcpWorker } from '../packages/cli/src/launcher/channel-acp-worker.js'
import { composeHeadlessManagedMemoryConnection } from '../packages/cli/src/launcher/channel-user-memory-connection.js'
import { channelExternalCatalog } from '../packages/cli/src/launcher/channel-external-catalog.js'
import {
  channelExternalAgySkipPermissions,
  type ChannelNativeSessionsInput,
} from '../packages/cli/src/launcher/channel-native-sessions-input.js'

const neonModelId = 'fm-3ac88261612399ec7bdda711/aiden/aiden-local-fakemodel-admin/gemini-4-neon'

describe('headless managed external runtime providers', () => {
  it('delegates owned managed providers and falls back to configured services', async () => {
    const managedConnect = vi.fn(async () => ({
      baseUrl: 'http://127.0.0.1:8398/v1',
      headers: { authorization: 'Bearer managed-token' },
      dispose() {},
    }))
    const connect = composeHeadlessManagedMemoryConnection(
      {
        providers: [{
          id: 'configured-svc',
          kind: 'model-service',
          displayName: 'Configured',
          baseUrl: 'https://example.com/v1',
          apiKeyEnv: 'CFG_KEY',
          protocols: ['openai-responses'],
          models: { codex: ['cfg-model'] },
        }],
        environmentVariables: [],
      },
      { CFG_KEY: 'cfg-token' },
      {
        owns: id => id === 'fm-aiden',
        connect: managedConnect,
      },
    )

    const signal = new AbortController().signal
    const managed = await connect('fm-aiden', neonModelId, signal)
    expect(managedConnect).toHaveBeenCalledWith('fm-aiden', neonModelId, signal)
    expect(managed.baseUrl).toBe('http://127.0.0.1:8398/v1')
    expect(managed.headers.authorization).toBe('Bearer managed-token')

    const fallback = await connect('configured-svc', 'cfg-model', signal)
    expect(fallback.baseUrl).toBe('https://example.com/v1')
    expect(fallback.headers.authorization).toBe('Bearer cfg-token')
  })

  it('exposes admitted managed providers such as fm-aiden gemini-4-neon under agy when wired', async () => {
    const connect = composeHeadlessManagedMemoryConnection(
      { providers: [], environmentVariables: [] },
      {},
      {
        owns: id => id === 'fm-aiden',
        connect: async () => ({
          baseUrl: 'http://127.0.0.1:8398/v1',
          headers: { authorization: 'Bearer managed-token' },
          dispose() {},
        }),
      },
    )
    const input = {
      models: async () => ({
        providers: [{
          providerId: 'fm-aiden',
          title: 'Aiden（fakemodel）',
          models: [{ id: neonModelId, label: 'gemini-4-neon' }],
        }],
      }),
      external: {
        config: async () => ({ providers: [], environmentVariables: [] }),
        env: {},
        managed: (id: string) => id === 'fm-aiden',
        connect,
      },
    } as unknown as ChannelNativeSessionsInput

    const catalog = await channelExternalCatalog(input, 'agy')
    expect(catalog.status).toBe('ok')
    expect(catalog.providers).toEqual([{
      providerId: 'fm-aiden',
      title: 'Aiden（fakemodel）',
      managed: true,
      source: 'managed',
      models: [{ id: neonModelId, label: 'gemini-4-neon' }],
      defaultModelId: neonModelId,
    }])
  })

  it('enables AGY skip-permissions only for runtime-managed + full-access + never approval', async () => {
    const makeStore = (externalRuntimePermissions?: 'runtime-managed') => ({
      snapshot: () => ({ taskConfig: { defaults: {}, scopes: [], permissions: [], externalRuntimePermissions } }),
    })
    const makeExec = (execution: string, approval: string) => ({
      defaults: async () => ({ revision: 1, settings: { execution, approval } }),
    })

    expect(channelExternalAgySkipPermissions(makeStore('runtime-managed') as never, undefined)).toEqual({})
    const allowed = channelExternalAgySkipPermissions(
      makeStore('runtime-managed') as never,
      makeExec('full-access', 'never') as never,
    )
    expect(await allowed.agySkipPermissions?.()).toBe(true)

    const noConsent = channelExternalAgySkipPermissions(
      makeStore(undefined) as never,
      makeExec('full-access', 'never') as never,
    )
    expect(await noConsent.agySkipPermissions?.()).toBe(false)

    const workspaceOnly = channelExternalAgySkipPermissions(
      makeStore('runtime-managed') as never,
      makeExec('workspace-write', 'never') as never,
    )
    expect(await workspaceOnly.agySkipPermissions?.()).toBe(false)

    const askApproval = channelExternalAgySkipPermissions(
      makeStore('runtime-managed') as never,
      makeExec('full-access', 'on-request') as never,
    )
    expect(await askApproval.agySkipPermissions?.()).toBe(false)
  })

  it('passes --dangerously-skip-permissions to agy acp only when authorized and not isolatedPlatform', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-agy-skip-perms-'))
    const traceFile = path.join(root, 'trace.jsonl')
    const agyScript = `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
if (process.argv.includes('--version')) { console.log('1.5.16'); process.exit(0); }
fs.appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');
const options = [
  { id: 'model', type: 'select', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Neon' }] },
  { id: 'mode', type: 'select', currentValue: 'default', options: [{ value: 'default', name: 'Default' }] },
];
readline.createInterface({ input: process.stdin }).on('line', line => {
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1, agentCapabilities: {} } }));
  } else if (req.method === 'session/new') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { sessionId: 's1', configOptions: options } }));
  } else if (req.id !== undefined) {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: {} }));
  }
});
`
    try {
      await writeFile(path.join(root, 'agy'), agyScript)
      await chmod(path.join(root, 'agy'), 0o755)
      const env = {
        PATH: `${root}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}/usr/bin:/bin`,
        HOME: root,
        AGY_LLM_GATEWAY_URL: 'http://127.0.0.1:1',
        AGY_LLM_GATEWAY_API_KEY: 'test-key',
      }
      const base = {
        runtime: 'agy' as const,
        config: createDefaultHomeConfig(),
        providerId: AGY_NATIVE_PROVIDER,
        model: 'gemini-4-neon',
        cwd: root,
        env,
        handlers: { update() {}, permission: async () => ({ outcome: { outcome: 'cancelled' as const } }) },
      }

      const w1 = await ChannelAcpWorker.start({ ...base, agySkipPermissions: true })
      await w1.close()
      const w2 = await ChannelAcpWorker.start({ ...base, agySkipPermissions: true, isolatedPlatform: true })
      await w2.close()
      const w3 = await ChannelAcpWorker.start({ ...base, agySkipPermissions: false })
      await w3.close()

      const calls = (await readFile(traceFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as string[])
      expect(calls).toHaveLength(3)
      expect(calls[0]).toContain('--dangerously-skip-permissions')
      expect(calls[1]).not.toContain('--dangerously-skip-permissions')
      expect(calls[1]).toContain('--sandbox')
      expect(calls[2]).not.toContain('--dangerously-skip-permissions')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
