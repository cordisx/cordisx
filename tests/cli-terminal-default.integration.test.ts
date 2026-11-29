import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { runCordisXCli } from '../packages/cli/src/cli/run.js'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-cli-default-'))
  roots.push(root)
  const config = path.join(root, 'config.json')
  const channel = path.join(root, 'apps', 'codex', 'profiles', 'default', 'channel-conversations.json')
  await mkdir(path.dirname(channel), { recursive: true })
  await writeFile(config, JSON.stringify(createDefaultHomeConfig()), { mode: 0o600 })
  await writeFile(channel, 'existing channel data and unresolved effects\n', { mode: 0o600 })
  const stdout: string[] = [], launches: string[] = []
  const env = { PATH: process.env.PATH, CORDISX_HOME: root, HOME: root }
  const runtime = {
    env,
    stdout: (line: string) => stdout.push(line),
    internalCheckTerminalClient: async (executable: string) => executable,
    internalSpawnTerminal: ((executable: string) => {
      launches.push(executable)
      return spawn(process.execPath, ['-e', 'process.exit(0)'])
    }) as typeof spawn,
  }
  return { root, config, channel, stdout, launches, runtime }
}

it('persists the shared default in the home config, honors explicit overrides, and preserves Channel state', async () => {
  const f = await fixture()
  const config = JSON.parse(await readFile(f.config, 'utf8')), channel = await readFile(f.channel, 'utf8')
  await runCordisXCli(['cli', '--show-default-runtime'], f.runtime)
  expect(f.stdout.pop()).toBe('[cordisx] default runtime: codex')
  await runCordisXCli(['cli', '--set-default-runtime', 'agy'], f.runtime)
  expect(f.stdout.pop()).toBe('[cordisx] default runtime: agy')
  expect(f.launches).toEqual([])
  expect(JSON.parse(await readFile(f.config, 'utf8'))).toEqual({
    ...config,
    environmentVariables: [{ name: 'CORDISX_DEFAULT_RUNTIME', value: 'agy', enabled: true }],
  })
  await expect(stat(path.join(f.root, 'cli-runtime.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  if (process.platform !== 'win32') expect((await stat(f.config)).mode & 0o077).toBe(0)
  expect(await readFile(f.channel, 'utf8')).toBe(channel)

  await runCordisXCli(['start', '--mode', 'cli', '--', '--version'], f.runtime)
  await runCordisXCli(['cli', 'codex', '--', '--version'], f.runtime)
  await runCordisXCli(['cli', 'claude-code', '--', '--version'], f.runtime)
  await runCordisXCli(['cli', '--', '--version'], f.runtime)
  expect(f.launches).toEqual(['agy', 'codex', 'claude', 'agy'])
  await runCordisXCli(['cli', '--show-default-runtime'], f.runtime)
  expect(f.stdout.pop()).toBe('[cordisx] default runtime: agy')
  expect(JSON.parse(await readFile(f.config, 'utf8'))).toMatchObject({
    environmentVariables: [{ name: 'CORDISX_DEFAULT_RUNTIME', value: 'agy', enabled: true }],
  })
  expect(await readFile(f.channel, 'utf8')).toBe(channel)
})

it.each(
  [
    ['codex', 'codex'],
    ['claude-code', 'claude'],
    ['agy', 'agy'],
    ['dsh', 'dsh'],
  ] as const,
)('uses %s when configured as the default', async (selection, executable) => {
  const f = await fixture()
  await runCordisXCli(['start', '--mode', 'cli', '--set-default-runtime', selection], f.runtime)
  await runCordisXCli(['cli', '--', '--version'], f.runtime)
  expect(f.launches).toEqual([executable])
})

it('preserves existing configuration and refuses to replace a generated entry', async () => {
  const f = await fixture()
  const config = {
    ...createDefaultHomeConfig(),
    environmentVariables: [
      { name: 'SYNTHETIC_TOKEN', value: 'keep-me', enabled: true, description: 'Saved value' },
      { name: 'DISABLED_VALUE', value: 'unchanged', enabled: false, generator: { kind: 'shell', script: 'true' } },
    ],
    plugins: [{ id: 'fixture', entry: '/synthetic/plugin.js', enabled: false, config: { nested: ['kept'] } }],
  }
  const channel = await readFile(f.channel, 'utf8')
  await writeFile(f.config, JSON.stringify(config))
  await runCordisXCli(['cli', '--set-default-runtime', 'agy'], f.runtime)
  expect(JSON.parse(await readFile(f.config, 'utf8'))).toEqual({
    ...config,
    environmentVariables: [...config.environmentVariables, {
      name: 'CORDISX_DEFAULT_RUNTIME',
      value: 'agy',
      enabled: true,
    }],
  })
  expect(await readFile(f.channel, 'utf8')).toBe(channel)
  const generated = {
    ...config,
    environmentVariables: [{
      name: 'CORDISX_DEFAULT_RUNTIME',
      value: 'agy',
      enabled: true,
      generator: { kind: 'shell', script: 'true' },
    }],
  }
  await writeFile(f.config, JSON.stringify(generated))
  const before = await readFile(f.config, 'utf8')
  await expect(runCordisXCli(['cli', '--set-default-runtime', 'dsh'], f.runtime)).rejects.toThrow('Cannot replace')
  expect(await readFile(f.config, 'utf8')).toBe(before)
})

it('uses the selected default to list compatible services and permits an explicit Codex override', async () => {
  const f = await fixture()
  await writeFile(
    f.config,
    JSON.stringify({
      ...createDefaultHomeConfig(),
      providers: [
        {
          id: 'codex-service',
          kind: 'model-service',
          displayName: 'Codex service',
          baseUrl: 'https://codex.example/v1',
          apiKeyEnv: 'CODEX_KEY',
          protocols: ['openai-responses'],
          models: { codex: ['model-c'] },
        },
        {
          id: 'agy-service',
          kind: 'model-service',
          displayName: 'AGY service',
          baseUrl: 'https://agy.example/v1beta',
          apiKeyEnv: 'AGY_KEY',
          protocols: ['google-generative-ai'],
          models: { agy: ['model-a'] },
        },
      ],
    }),
  )
  await runCordisXCli(['cli', '--set-default-runtime', 'agy'], f.runtime)
  await runCordisXCli(['cli', '--list'], f.runtime)
  const agy = JSON.parse(f.stdout.pop()!)
  expect(agy.providers.map((item: { providerId: string }) => item.providerId)).toEqual(['agy-service'])
  await runCordisXCli(['cli', 'codex', '--list'], f.runtime)
  const codex = JSON.parse(f.stdout.pop()!)
  expect(codex.providers.map((item: { providerId: string }) => item.providerId)).toEqual(['codex-service'])
})

it('applies a selected model service to the configured default runtime', async () => {
  const f = await fixture()
  await writeFile(
    f.config,
    JSON.stringify({
      ...createDefaultHomeConfig(),
      providers: [{
        id: 'agy-service',
        kind: 'model-service',
        displayName: 'AGY service',
        baseUrl: 'https://agy.example/v1beta',
        apiKeyEnv: 'AGY_KEY',
        protocols: ['google-generative-ai'],
        models: { agy: ['model-a'] },
      }],
      environmentVariables: [{ name: 'AGY_KEY', value: 'synthetic-key', enabled: true }],
    }),
  )
  const config = JSON.parse(await readFile(f.config, 'utf8'))
  let observed = false
  const runtime = {
    ...f.runtime,
    internalAgyGatewayPolicy: async () => {},
    internalSpawnTerminal: ((executable: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
      expect(executable).toBe('agy')
      expect(args).toContain('model-a')
      expect(args.join(' ')).not.toContain('synthetic-key')
      expect(options.env.AGY_LLM_GATEWAY_API_KEY).toBe('synthetic-key')
      expect(options.env.AGY_LLM_GATEWAY_URL).toBe('https://agy.example')
      observed = true
      return spawn(process.execPath, ['-e', 'process.exit(0)'])
    }) as typeof spawn,
  }
  await runCordisXCli(['cli', '--set-default-runtime', 'agy'], runtime)
  await runCordisXCli(['cli', '-s', 'agy-service', '-m', 'model-a', '--', '--version'], runtime)
  expect(observed).toBe(true)
  expect(JSON.parse(await readFile(f.config, 'utf8'))).toEqual({
    ...config,
    environmentVariables: [
      ...config.environmentVariables,
      { name: 'CORDISX_DEFAULT_RUNTIME', value: 'agy', enabled: true },
    ],
  })
})

it.skipIf(process.platform === 'win32')('starts a real selected executable with the configured default', async () => {
  const f = await fixture()
  const bin = path.join(f.root, 'bin'), log = path.join(f.root, 'launches.log')
  await mkdir(bin)
  await writeFile(
    path.join(bin, 'agy'),
    [
      '#!/usr/bin/env node',
      "const fs = require('node:fs')",
      "fs.appendFileSync(process.env.CLI_PROBE_LOG, JSON.stringify(process.argv.slice(2)) + '\\n')",
      "if (process.argv.includes('--version')) console.log('1.5.20')",
    ].join('\n'),
    { mode: 0o700 },
  )
  const runtime = {
    env: {
      ...f.runtime.env,
      PATH: [bin, path.dirname(process.execPath), process.env.PATH ?? ''].join(path.delimiter),
      CLI_PROBE_LOG: log,
    },
    stdout: f.runtime.stdout,
  }
  await runCordisXCli(['cli', '--set-default-runtime', 'agy'], runtime)
  await runCordisXCli(['start', '--mode', 'cli', '--', 'synthetic-command', '--literal'], runtime)
  const calls = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  expect(calls).toEqual([['--version'], ['synthetic-command', '--literal']])
})

it('rejects an invalid saved runtime without launching and permits an explicit runtime', async () => {
  const f = await fixture()
  const spawnTerminal = vi.fn(f.runtime.internalSpawnTerminal)
  const runtime = { ...f.runtime, internalSpawnTerminal: spawnTerminal }
  await expect(runCordisXCli(['cli', '--set-default-runtime', 'unknown'], runtime)).rejects.toThrow('runtime')
  await expect(runCordisXCli(['cli', '--set-default-runtime', 'agy', '--', '--version'], runtime))
    .rejects.toThrow('no other arguments')
  await writeFile(
    f.config,
    JSON.stringify({
      ...createDefaultHomeConfig(),
      environmentVariables: [{ name: 'CORDISX_DEFAULT_RUNTIME', value: 'invalid', enabled: true }],
    }),
    { mode: 0o600 },
  )
  await expect(runCordisXCli(['cli', '--', '--version'], runtime)).rejects.toThrow('CORDISX_DEFAULT_RUNTIME')
  const original = await readFile(f.config, 'utf8')
  await expect(runCordisXCli(['cli', '--set-default-runtime', 'agy'], runtime)).rejects.toThrow('Cannot replace')
  expect(await readFile(f.config, 'utf8')).toBe(original)
  expect(spawnTerminal).not.toHaveBeenCalled()
  await runCordisXCli(['cli', 'codex', '--', '--version'], runtime)
  expect(f.launches).toEqual(['codex'])
})

it.skipIf(process.platform === 'win32')('does not follow a home config symlink when saving', async () => {
  const f = await fixture()
  const target = path.join(f.root, 'unrelated.json')
  const content = JSON.stringify(createDefaultHomeConfig())
  await writeFile(target, content)
  await rm(f.config)
  await symlink(target, f.config)
  await expect(runCordisXCli(['cli', '--set-default-runtime', 'agy'], f.runtime)).rejects.toThrow('symbolic link')
  expect(await readFile(target, 'utf8')).toBe(content)
})
