import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { runCordisXCli } from '../packages/cli/src/cli/run.js'

it('runs ordinary native Codex commands without a Host or CordisX config', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-cli-terminal-startup-'))
  const missing = path.join(root, 'missing-home')
  const env = { ...process.env, CORDISX_HOME: missing }
  for (const key of Object.keys(env)) if (key.startsWith('CORDISX_') && key !== 'CORDISX_HOME') delete env[key]
  const received: string[][] = []
  try {
    await runCordisXCli(['cli', '--', '--version'], {
      internalCheckTerminalClient: async executable => executable,
      env: {
        ...env,
        CORDISX_NATIVE_CONTROL_NONCE: 'old-app',
        CORDISX_SUPERVISOR_HOME: '/old-app',
        CODEX_THREAD_ID: 'old-thread',
        CODEX_CLI_PATH: '/old-intermediary',
      },
      internalSpawnTerminal: ((executable: string, args: string[], options: object) => {
        received.push(args)
        expect(executable).toBe('codex')
        expect(options).toMatchObject({ stdio: 'inherit', shell: false })
        for (
          const key of ['CORDISX_NATIVE_CONTROL_NONCE', 'CORDISX_SUPERVISOR_HOME', 'CODEX_THREAD_ID', 'CODEX_CLI_PATH']
        ) {
          expect((options as any).env).not.toHaveProperty(key)
        }
        return spawn(process.execPath, ['-e', 'process.exit(0)'])
      }) as typeof spawn,
    })
    expect(received).toEqual([['--version']])
    await expect(readFile(path.join(missing, 'config.json'))).rejects.toThrow()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
