import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { runCordisXCli } from '../packages/cli/src/cli/run.js'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import {
  supportsAgyAppGatewayVersion,
  supportsAgyAppShellCaptureContract,
} from '../packages/cli/src/cli/agy-desktop-command.js'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function fixture(models: string[] = ['model-one', 'model-two']) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-agy-app-'))
  roots.push(root)
  const file = path.join(root, 'config.json')
  const raw = JSON.stringify({
    ...createDefaultHomeConfig(),
    providers: [{
      id: 'service',
      kind: 'model-service',
      displayName: 'Service',
      baseUrl: 'https://gateway.example/v1beta',
      apiKeyEnv: 'KEY',
      protocols: ['google-generative-ai'],
      ...(models.length ? { models: { agy: models } } : {}),
    }],
    environmentVariables: [{ name: 'KEY', value: 'PRIVATE_TEST_KEY', enabled: true }],
  })
  await writeFile(file, raw, { mode: 0o600 })
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    ...(process.platform === 'win32' ? {} : { SHELL: '/bin/sh' }),
    CORDISX_HOME: root,
    AGY_LLM_GATEWAY_HEADERS: 'stale',
    GOOGLE_GEMINI_BASE_URL: 'https://stale.example',
  }
  const desktop = {
    resolve: vi.fn(async () => '/fixture/Antigravity'),
    assertGatewayVersion: vi.fn(async () => {}),
    running: vi.fn(async () => false),
    launch: vi.fn(async () => 1234),
  }
  const output: string[] = []
  return { env, desktop, raw, file, output }
}

it('starts Antigravity App with a selected service and its model catalog without choosing one model', async () => {
  const f = await fixture()
  await runCordisXCli(['start', '--mode', 'app', 'agy', '--service', 'service'], {
    env: f.env,
    internalAgyDesktop: f.desktop,
    internalAgyGatewayPolicy: async () => {},
    stdout: line => f.output.push(line),
  })
  expect(f.desktop.launch).toHaveBeenCalledOnce()
  expect(f.desktop.assertGatewayVersion).toHaveBeenCalledOnce()
  const [executable, _cwd, env, foreground] = f.desktop.launch.mock.calls[0]!
  expect(executable).toBe('/fixture/Antigravity')
  expect(foreground).toBe(false)
  expect(env).toMatchObject({
    AGY_LLM_GATEWAY_URL: 'https://gateway.example',
    AGY_LLM_GATEWAY_API_KEY: 'PRIVATE_TEST_KEY',
    AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'genai',
    AGY_LLM_GATEWAY_MODELS: 'model-one,model-two',
  })
  expect(env).not.toHaveProperty('AGY_LLM_GATEWAY_HEADERS')
  expect(env).not.toHaveProperty('GOOGLE_GEMINI_BASE_URL')
  expect(f.output.join('')).not.toContain('PRIVATE_TEST_KEY')
  expect(await readFile(f.file, 'utf8')).toBe(f.raw)
})

it('requires a known App version with enterprise gateway support', () => {
  expect(supportsAgyAppGatewayVersion('2.14.9')).toBe(false)
  expect(supportsAgyAppGatewayVersion('2.15.0-rc.1')).toBe(false)
  expect(supportsAgyAppGatewayVersion('2.15.0')).toBe(true)
  expect(supportsAgyAppGatewayVersion('3.0.0')).toBe(true)
  expect(supportsAgyAppGatewayVersion('unknown')).toBe(false)
})

it('rejects an unrecognized App shell environment contract while accepting audited 2.15..2.38 digests', () => {
  const audited236 = [
    'a6cd83287d7d1eaeab7af450e5af3eff960a2869e7eabd5ce1d8ce8459e87dcd',
    'bd08603ee9c210dd0eebb5e5eb2124522660f198b2e12f53a4fbd2c9763a6e44',
    '8d5c6ec4ff5c5f879a01b4275fc91c91fb5797ffa2f92af9c94ebda30c2da3f8',
  ]
  const audited238 = [
    'a2b074868d01f1203cacce1dd351e7f4c0d5f991dbcedab58f03b9c5fdfd95bb',
    'bd08603ee9c210dd0eebb5e5eb2124522660f198b2e12f53a4fbd2c9763a6e44',
    '8d5c6ec4ff5c5f879a01b4275fc91c91fb5797ffa2f92af9c94ebda30c2da3f8',
  ]
  expect(supportsAgyAppShellCaptureContract(audited236)).toBe(true)
  expect(supportsAgyAppShellCaptureContract(audited238)).toBe(true)
  expect(supportsAgyAppShellCaptureContract([audited236[0]!, 'changed', audited236[2]!])).toBe(false)
  expect(supportsAgyAppShellCaptureContract(audited236.slice(0, 2))).toBe(false)
})

it('allows an App gateway without a model catalog and refuses to alter a running App', async () => {
  const f = await fixture([])
  const options = {
    env: f.env,
    internalAgyDesktop: f.desktop,
    internalAgyGatewayPolicy: async () => {},
    stdout: (line: string) => f.output.push(line),
  }
  await runCordisXCli(['start', 'agy', '-s', 'service'], options)
  expect(f.desktop.launch.mock.calls[0]![2]).not.toHaveProperty('AGY_LLM_GATEWAY_MODELS')
  f.desktop.running.mockResolvedValueOnce(true)
  await expect(runCordisXCli(['start', 'agy', '-s', 'service'], options)).rejects.toThrow('already running')
  expect(f.desktop.launch).toHaveBeenCalledOnce()
  await expect(runCordisXCli(['start', 'agy', '-s', 'service', '-m', 'model-one'], options)).rejects.toThrow('model')
})
