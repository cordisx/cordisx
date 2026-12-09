import { spawn } from 'node:child_process'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { request as httpsRequest } from 'node:https'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runCordisXCli } from '../packages/cli/src/cli/run.js'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { readLiveAgyGatewayBinding } from '../packages/cli/src/launcher/agy-profile-lifecycle.js'

const tempRoots: string[] = []
const killablePids: number[] = []
const serverClosers: (() => Promise<void>)[] = []

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

afterEach(async () => {
  while (serverClosers.length > 0) {
    await serverClosers.pop()?.().catch(() => undefined)
  }
  for (const pid of killablePids.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch { /* Already exited. */ }
  }
  for (const root of tempRoots.splice(0)) {
    await rm(root, { recursive: true, force: true })
  }
})

async function createFakeAgyExecutable(dir: string, envRecordPath: string): Promise<string> {
  const exePath = path.join(dir, 'fake-antigravity-host')
  const script = `#!${process.execPath}
const fs = require('node:fs');
const http = require('node:http');
const portArg = process.argv.find(a => a.startsWith('--remote-debugging-port='));
const port = portArg ? Number(portArg.split('=')[1]) : 0;
fs.writeFileSync(${JSON.stringify(envRecordPath)}, JSON.stringify({
  pid: process.pid,
  argv: process.argv.slice(2),
  AGY_LLM_GATEWAY_URL: process.env.AGY_LLM_GATEWAY_URL || null,
  AGY_LLM_GATEWAY_MODELS: process.env.AGY_LLM_GATEWAY_MODELS || null,
  AGY_LLM_GATEWAY_CA_CERT: process.env.AGY_LLM_GATEWAY_CA_CERT || null,
  SSL_CERT_FILE: process.env.SSL_CERT_FILE || null,
  NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS || null,
  ANTIGRAVITY_GEMINI_DIR: process.env.ANTIGRAVITY_GEMINI_DIR || null,
}), { mode: 0o600 });
const srv = http.createServer((req, res) => {
  if (req.url === '/json/list') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify([]));
    return;
  }
  res.writeHead(404);
  res.end();
});
srv.listen(port, '127.0.0.1');
process.on('SIGTERM', () => srv.close(() => process.exit(0)));
`
  await writeFile(exePath, script, { mode: 0o700 })
  await chmod(exePath, 0o700)
  return exePath
}

describe('Managed Antigravity Profile Lifecycle & Ownership Safety', () => {
  it(
    'manages start, status, live provider hot-switching without restarting hostPid, restart, and stop in isolated CORDISX_HOME',
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'cx-agy-lifecycle-'))
      tempRoots.push(root)

      // Mock upstream providers A and B
      const upstreamServer = createServer((req, res) => {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { model?: string }
          const tag = req.url?.startsWith('/prov-a') ? 'ProviderA' : 'ProviderB'
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            id: 'cmpl-1',
            object: 'chat.completion',
            choices: [{
              index: 0,
              message: { role: 'assistant', content: `${tag}:${body.model}` },
              finish_reason: 'stop',
            }],
          }))
        })
      })
      await new Promise<void>(resolve => upstreamServer.listen(0, '127.0.0.1', resolve))
      serverClosers.push(async () => {
        upstreamServer.closeAllConnections()
        await new Promise<void>(resolve => upstreamServer.close(() => resolve()))
      })
      const upstreamOrigin = `http://127.0.0.1:${(upstreamServer.address() as net.AddressInfo).port}`

      const cordisxHome = path.join(root, 'cordisx-home')
      const fakeHome = path.join(root, 'user-home')
      await writeFile(
        path.join(root, 'dummy'),
        '',
      )
      const configPath = path.join(cordisxHome, 'config.json')
      await rm(cordisxHome, { recursive: true, force: true })
      const { mkdir } = await import('node:fs/promises')
      await mkdir(cordisxHome, { recursive: true, mode: 0o700 })
      await mkdir(fakeHome, { recursive: true, mode: 0o700 })

      await writeFile(
        configPath,
        JSON.stringify({
          ...createDefaultHomeConfig(),
          providers: [
            {
              id: 'prov-a',
              kind: 'model-service',
              displayName: 'Provider Alpha',
              baseUrl: `${upstreamOrigin}/prov-a/v1`,
              apiKeyEnv: 'K',
              protocols: ['openai-completions'],
              models: { agy: ['alpha-1', 'alpha-2'] },
            },
            {
              id: 'prov-b',
              kind: 'model-service',
              displayName: 'Provider Beta',
              baseUrl: `${upstreamOrigin}/prov-b/v1`,
              apiKeyEnv: 'K',
              protocols: ['openai-completions'],
              models: { agy: ['beta-1', 'beta-2'] },
            },
          ],
          environmentVariables: [{ name: 'K', value: 'UPSTREAM_SECRET', enabled: true }],
        }),
        { mode: 0o600 },
      )

      const envRecordPath = path.join(root, 'fake-agy-env.json')
      const fakeExe = await createFakeAgyExecutable(root, envRecordPath)

      const baseEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: fakeHome,
        CORDISX_HOME: cordisxHome,
        CORDISX_AGY_SKIP_SERVICE_OWNER: '1',
        CORDISX_AGY_SKIP_SHELL_SHIM: '1',
      }

      const runJson = async (args: string[]) => {
        const lines: string[] = []
        await runCordisXCli([...args, '--json'], {
          cwd: root,
          homedir: fakeHome,
          env: baseEnv,
          internalAgyGatewayPolicy: async () => {},
          stdout: line => lines.push(line),
        })
        return JSON.parse(lines.at(-1)!) as Record<string, unknown>
      }

      // 1. Start managed `agy default` in `host-isolated` mode
      const started = await runJson([
        'start',
        'agy',
        'default',
        '--executable',
        fakeExe,
        '--data',
        'host-isolated',
        '--service',
        'prov-a',
        '--model',
        'alpha-1',
      ])
      if (typeof started.pid === 'number') killablePids.push(started.pid)
      if (typeof started.hostPid === 'number') killablePids.push(started.hostPid)

      expect(started).toMatchObject({
        app: 'agy',
        profile: 'default',
        status: 'ready',
        activeProvider: {
          serviceId: 'prov-a',
          modelId: 'alpha-1',
        },
      })
      const firstHostPid = started.hostPid as number
      expect(isPidAlive(firstHostPid)).toBe(true)

      // Verify fake Antigravity child received TLS trust env vars & cordisx/active model!
      let recordedText = ''
      for (let attempt = 0; attempt < 40; attempt += 1) {
        try {
          recordedText = await readFile(envRecordPath, 'utf8')
          if (recordedText.trim()) break
        } catch { /* Wait for spawned Node child to flush envRecordPath. */ }
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      const recordedEnv = JSON.parse(recordedText) as Record<string, string>
      expect(recordedEnv.AGY_LLM_GATEWAY_URL).toBe(started.gatewayUrl)
      expect(recordedEnv.AGY_LLM_GATEWAY_MODELS).toContain('cordisx/active')
      expect(recordedEnv.AGY_LLM_GATEWAY_CA_CERT).toBeTruthy()
      expect(recordedEnv.SSL_CERT_FILE).toBeTruthy()
      expect(recordedEnv.NODE_EXTRA_CA_CERTS).toBe(recordedEnv.AGY_LLM_GATEWAY_CA_CERT)

      // Verify MCP plugin was staged inside the isolated geminiDir!
      const stagedMcp = JSON.parse(
        await readFile(
          path.join(recordedEnv.ANTIGRAVITY_GEMINI_DIR!, 'config', 'plugins', 'cordisx', 'mcp_config.json'),
          'utf8',
        ),
      )
      expect(stagedMcp.mcpServers.cordisx.args).toContain('mcp-serve')

      // Verify HTTPS completion request to `cordisx/active` routes to Provider A
      const liveBinding = (await readLiveAgyGatewayBinding(cordisxHome, 'default'))!
      const gatewayToken = (await readFile(liveBinding.binding.gatewayTokenFile, 'utf8')).trim()

      const callActiveModel = async (): Promise<string> => {
        const payload = Buffer.from(
          JSON.stringify({ model: 'cordisx/active', messages: [{ role: 'user', content: 'hi' }] }),
        )
        return await new Promise((resolve, reject) => {
          const req = httpsRequest(
            new URL('/v1/chat/completions', liveBinding.binding.gatewayUrl),
            {
              method: 'POST',
              ca: liveBinding.caCertPem,
              headers: {
                authorization: `Bearer ${gatewayToken}`,
                'content-type': 'application/json',
                'content-length': String(payload.length),
              },
            },
            res => {
              const chunks: Buffer[] = []
              res.on('data', (c: Buffer) => chunks.push(c))
              res.on('end', () => {
                const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
                resolve(parsed.choices[0].message.content as string)
              })
            },
          )
          req.on('error', reject)
          req.end(payload)
        })
      }

      expect(await callActiveModel()).toBe('ProviderA:alpha-1')

      // 2. `status agy default --json` reports `ready`
      const status = await runJson(['status', 'agy', 'default'])
      expect(status).toMatchObject({
        app: 'agy',
        profile: 'default',
        status: 'ready',
        hostPid: firstHostPid,
      })

      // 3. `cordisx agy provider set --service prov-b --model beta-2 --json` hot-switches LIVE without restarting hostPid!
      const switched = await runJson([
        'agy',
        'provider',
        'set',
        '--profile',
        'default',
        '--service',
        'prov-b',
        '--model',
        'beta-2',
      ])
      expect(switched).toMatchObject({
        applies: 'hot-switched',
        active: { serviceId: 'prov-b', modelId: 'beta-2' },
      })
      expect(await callActiveModel()).toBe('ProviderB:beta-2')
      expect((await runJson(['status', 'agy', 'default'])).hostPid).toBe(firstHostPid)

      // 4. `cordisx restart agy default` replaces hostPid cleanly and retains persisted `prov-b/beta-2`!
      const restarted = await runJson([
        'restart',
        'agy',
        'default',
        '--executable',
        fakeExe,
        '--data',
        'host-isolated',
      ])
      if (typeof restarted.pid === 'number') killablePids.push(restarted.pid)
      if (typeof restarted.hostPid === 'number') killablePids.push(restarted.hostPid)
      expect(restarted.status).toBe('ready')
      expect(restarted.hostPid).not.toBe(firstHostPid)
      expect(isPidAlive(firstHostPid)).toBe(false)
      expect(restarted.activeProvider).toMatchObject({ serviceId: 'prov-b', modelId: 'beta-2' })

      // 5. `cordisx stop agy default` stops owned hostPid + supervisor cleanly!
      const secondHostPid = restarted.hostPid as number
      const stopped = await runJson(['stop', 'agy', 'default', '--executable', fakeExe])
      expect(stopped).toEqual({ app: 'agy', profile: 'default', status: 'stopped', stopped: true })
      expect(isPidAlive(secondHostPid)).toBe(false)

      const afterStop = await runJson(['status', 'agy', 'default'])
      expect(afterStop.status).toBe('stopped')
    },
    30_000,
  )

  it.skipIf(process.platform === 'win32')(
    'fails closed on stop and shared start when an unmanaged Antigravity process is running, leaving the unmanaged PID untouched',
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'cx-agy-unmanaged-'))
      tempRoots.push(root)
      const cordisxHome = path.join(root, 'cordisx-home')
      const fakeHome = path.join(root, 'user-home')
      const { mkdir } = await import('node:fs/promises')
      await mkdir(cordisxHome, { recursive: true, mode: 0o700 })
      await mkdir(fakeHome, { recursive: true, mode: 0o700 })

      const fakeExe = await createFakeAgyExecutable(root, path.join(root, 'unmanaged-env.json'))

      // Spawn an UNMANAGED fake Antigravity process directly outside CordisX!
      const unmanaged = spawn(fakeExe, ['--unmanaged-user-instance'], { stdio: 'ignore' })
      const unmanagedPid = await new Promise<number>((resolve, reject) => {
        unmanaged.once('error', reject)
        unmanaged.once('spawn', () => resolve(unmanaged.pid!))
      })
      killablePids.push(unmanagedPid)

      const runtime = {
        cwd: root,
        homedir: fakeHome,
        env: {
          PATH: process.env.PATH,
          HOME: fakeHome,
          CORDISX_HOME: cordisxHome,
          CORDISX_AGY_SKIP_SERVICE_OWNER: '1',
        },
        internalAgyGatewayPolicy: async () => {},
        stdout: () => {},
      }

      // 1. `cordisx stop agy default` MUST fail closed and NEVER kill the unmanaged process!
      await expect(
        runCordisXCli(['stop', 'agy', 'default', '--executable', fakeExe], runtime),
      ).rejects.toThrow(/Refusing to stop unmanaged Antigravity App process/)
      expect(isPidAlive(unmanagedPid)).toBe(true)

      // 2. `cordisx start agy default` (shared mode) MUST fail closed while unmanaged process is running!
      await expect(
        runCordisXCli(['start', 'agy', 'default', '--executable', fakeExe], runtime),
      ).rejects.toThrow(/Unmanaged Antigravity App is already running/)
      expect(isPidAlive(unmanagedPid)).toBe(true)
    },
    15_000,
  )
})
