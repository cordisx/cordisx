import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { runCordisXCli } from '../packages/cli/src/cli/run.js'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

it('opens Desktop with its existing environment and rejects model-service selection', async () => {
  const desktop = { resolve: vi.fn(async () => '/fixture/DeepSeek Harness'), launch: vi.fn(async () => 1234) }
  const env = { HOME: '/fixture/home', DSH_HOME: '/fixture/dsh' }
  const output: string[] = []
  const runtime = { env, internalDshDesktop: desktop, stdout: (line: string) => output.push(line) }
  await runCordisXCli(['start', '--mode', 'app', 'dsh'], runtime)
  expect(desktop.launch).toHaveBeenCalledWith('/fixture/DeepSeek Harness', '/fixture/home', env, false)
  expect(output.join(' ')).toContain('choose a provider in the App')
  await expect(runCordisXCli(['start', 'dsh', '--service', 'service'], runtime)).rejects.toThrow('manages its model')
  await expect(runCordisXCli(['start', 'dsh', '--model', 'model'], runtime)).rejects.toThrow('manages its model')
  await expect(runCordisXCli(['start', 'dsh', '--provider', 'service'], runtime)).rejects.toThrow('own providers')
  expect(desktop.launch).toHaveBeenCalledOnce()
})

it.skipIf(process.platform === 'win32')('resolves and starts a custom Desktop executable without a shell', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-dsh-desktop-'))
  roots.push(root)
  const executable = path.join(root, 'desktop'), marker = path.join(root, 'started')
  await writeFile(executable, '#!/bin/sh\nprintf started > "$DSH_FIXTURE_MARKER"\n', { mode: 0o700 })
  const env = { PATH: process.env.PATH, HOME: root, DSH_FIXTURE_MARKER: marker }
  await runCordisXCli(['start', 'dsh', '--executable', executable, '--dry-run'], { env, stdout: () => {} })
  await expect(access(marker)).rejects.toThrow()
  await runCordisXCli(['start', 'dsh', '--executable', executable], { env, stdout: () => {} })
  await vi.waitFor(async () => expect(await readFile(marker, 'utf8')).toBe('started'))
  await expect(access(path.join(root, '.dsh'))).rejects.toThrow()
})
