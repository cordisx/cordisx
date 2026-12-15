import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import {
  type BrowserPolicyLike,
  buildManagedChromeSpawnSpec,
  discoverRunningChromeEndpoints,
  getStandardChromeUserDataDirs,
  inspectPrivilegedLaunchUsage,
  ManagedBrowserProcessManager,
  parseDevToolsActivePort,
  toPublicDiscoveredEndpoint,
  validateAndSanitizeLaunchConfig,
} from '../src/index.js'

function makePolicy(input: { isAdmin?: boolean; scopes?: readonly string[] }): BrowserPolicyLike {
  const scopes = new Set(input.scopes ?? [])
  return {
    isAdmin: Boolean(input.isAdmin),
    can: scope => Boolean(input.isAdmin) || scopes.has(scope),
  }
}

describe('DevToolsActivePort parser & Mode 1a Chrome discovery', () => {
  it('parses valid Chrome 136+ DevToolsActivePort contents and rejects malformed files', () => {
    expect(parseDevToolsActivePort('9222\n/devtools/browser/abc-123\n')).toEqual({
      port: 9222,
      wsPath: '/devtools/browser/abc-123',
    })
    expect(parseDevToolsActivePort('9333\r\n/devtools/browser/xyz-999\r\n')).toEqual({
      port: 9333,
      wsPath: '/devtools/browser/xyz-999',
    })
    expect(parseDevToolsActivePort('not-a-port\n/devtools/browser/abc')).toBeUndefined()
    expect(parseDevToolsActivePort('9222\n/invalid/path')).toBeUndefined()
    expect(parseDevToolsActivePort('9222')).toBeUndefined()
    expect(parseDevToolsActivePort('70000\n/devtools/browser/abc')).toBeUndefined()
  })

  it('lists standard Chromium user-data dirs for macOS and Linux', () => {
    const macDirs = getStandardChromeUserDataDirs('darwin', '/Users/tester')
    expect(macDirs.some(d => d.browserName === 'Google Chrome' && d.userDataDir.includes('Google/Chrome'))).toBe(true)
    expect(macDirs.some(d => d.browserName === 'Arc')).toBe(true)
    expect(macDirs.some(d => d.browserName === 'Microsoft Edge')).toBe(true)
    expect(macDirs.some(d => d.browserName === 'Brave Browser')).toBe(true)

    const linuxDirs = getStandardChromeUserDataDirs('linux', '/home/tester')
    expect(linuxDirs.some(d => d.userDataDir === '/home/tester/.config/google-chrome')).toBe(true)
    expect(linuxDirs.some(d => d.userDataDir === '/home/tester/.config/chromium')).toBe(true)
  })

  it('discovers running Chrome via DevToolsActivePort + port probe and strips raw wsUrl in public projection', async () => {
    const chromePortFile = '/Users/tester/Library/Application Support/Google/Chrome/DevToolsActivePort'
    const endpoints = await discoverRunningChromeEndpoints({
      platform: 'darwin',
      homeDir: '/Users/tester',
      probePorts: [9222, 9229],
      readFileFn: async filePath => {
        if (filePath === chromePortFile) {
          return '9222\n/devtools/browser/live-uuid-1\n'
        }
        const err = new Error('ENOENT') as NodeJS.ErrnoException
        err.code = 'ENOENT'
        throw err
      },
      fetchFn: async url => {
        if (url === 'http://127.0.0.1:9222/json/version') {
          return new Response(
            JSON.stringify({
              Browser: 'Chrome/136.0.7103.92',
              webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/live-uuid-1',
            }),
            { status: 200 },
          )
        }
        if (url === 'http://127.0.0.1:9222/json/list') {
          return new Response(JSON.stringify([{ id: 't1', type: 'page' }, { id: 't2', type: 'page' }]), { status: 200 })
        }
        if (url === 'http://127.0.0.1:9229/json/version') {
          return new Response(
            JSON.stringify({
              Browser: 'Chromium/136.0.0.0',
              webSocketDebuggerUrl: 'ws://127.0.0.1:9229/devtools/browser/probed-uuid-2',
            }),
            { status: 200 },
          )
        }
        if (url === 'http://127.0.0.1:9229/json/list') {
          return new Response(JSON.stringify([{ id: 'p1', type: 'page' }]), { status: 200 })
        }
        return new Response('', { status: 404 })
      },
    })

    expect(endpoints).toHaveLength(2)
    const activePortEp = endpoints.find(e => e.source === 'devtools-active-port')
    expect(activePortEp?.browserName).toBe('Google Chrome')
    expect(activePortEp?.targetCount).toBe(2)
    expect(activePortEp?.wsUrl).toBe('ws://127.0.0.1:9222/devtools/browser/live-uuid-1')

    const pub = toPublicDiscoveredEndpoint(activePortEp!)
    expect(pub.browserName).toBe('Google Chrome')
    expect(JSON.stringify(pub)).not.toContain('9222')
    expect(JSON.stringify(pub)).not.toContain('ws://')
    expect(JSON.stringify(pub)).not.toContain('live-uuid-1')
  })
})

describe('Launch-arg sanitization & runAsUser RBAC enforcement', () => {
  const memberPolicy = makePolicy({ isAdmin: false, scopes: ['browser.view', 'browser.manage-profiles'] })
  const privilegedPolicy = makePolicy({ isAdmin: false, scopes: ['host.browser.launch-privileged'] })
  const adminPolicy = makePolicy({ isAdmin: true })

  it('allows safe managed launch config for standard non-admin members', () => {
    const res = validateAndSanitizeLaunchConfig(
      {
        headless: true,
        profileDirectory: 'Profile 1',
        proxyServer: 'http://127.0.0.1:7890',
        noProxy: 'localhost,127.0.0.1,.corp.local',
        windowSize: { width: 1440, height: 900 },
        extraArgs: ['--lang=zh-CN', '--mute-audio'],
        env: { TZ: 'Asia/Shanghai' },
        startUrl: 'https://example.com',
      },
      memberPolicy,
    )
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.config.usesPrivilegedOptions).toBe(false)
    expect(res.config.extraArgs).toEqual(['--lang=zh-CN', '--mute-audio'])
    expect(res.config.env).toEqual({ TZ: 'Asia/Shanghai' })
  })

  it('blocks runAsUser, custom executablePath, and privileged flags for non-admin callers', () => {
    const raw = {
      runAsUser: 'sandboxuser',
      executablePath: '/opt/custom/chrome',
      extraArgs: ['--no-sandbox'],
      env: { CUSTOM_SECRET_FLAG: '1' },
    }
    expect(inspectPrivilegedLaunchUsage(raw)).toEqual([
      'launchConfig.runAsUser',
      'launchConfig.executablePath',
      'launchConfig.extraArgs(--no-sandbox)',
      'launchConfig.env.CUSTOM_SECRET_FLAG',
    ])

    const res = validateAndSanitizeLaunchConfig(raw, memberPolicy)
    expect(res.ok).toBe(false)
    if (res.ok) return
    expect(res.issues.every(issue => issue.code === 'PRIVILEGED_OPTION_FORBIDDEN')).toBe(true)
    expect(res.issues.length).toBe(4)
  })

  it('permits runAsUser and custom executablePath for privileged admins while still blocking unsafe flags/metacharacters', () => {
    const okRes = validateAndSanitizeLaunchConfig(
      {
        runAsUser: 'browser_bot',
        executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        extraArgs: ['--no-sandbox', '--lang=en-US'],
      },
      privilegedPolicy,
    )
    expect(okRes.ok).toBe(true)
    if (!okRes.ok) return

    const spawnSpec = buildManagedChromeSpawnSpec({
      resolvedExecutable: okRes.config.executablePath!,
      isolatedUserDataDir: '/tmp/cordisx-isolated-1',
      sanitized: okRes.config,
    })
    expect(spawnSpec.command).toBe('sudo')
    expect(spawnSpec.args.slice(0, 5)).toEqual([
      '-n',
      '-u',
      'browser_bot',
      '--',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ])
    expect(spawnSpec.args).toContain('--remote-debugging-port=0')
    expect(spawnSpec.args).toContain('--user-data-dir=/tmp/cordisx-isolated-1')

    const malicious = validateAndSanitizeLaunchConfig(
      {
        runAsUser: 'root;rm -rf /',
        executablePath: '/usr/bin/chrome;whoami',
        extraArgs: ['--remote-debugging-port=9222', '--disable-web-security', '--renderer-cmd-prefix=sh'],
        env: { LD_PRELOAD: '/tmp/evil.so', DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib' },
      },
      adminPolicy,
    )
    expect(malicious.ok).toBe(false)
    if (malicious.ok) return
    expect(malicious.issues.length).toBeGreaterThanOrEqual(6)
  })

  it('spawns isolated managed Chrome with shell:false, parses stderr DevTools URL, and cleans up on stop', async () => {
    const tempBase = await mkdtemp(path.join(os.tmpdir(), 'cordisx-cdp-mgr-'))
    try {
      let capturedShell: boolean | undefined
      let capturedArgs: readonly string[] = []
      const fakeChild = new EventEmitter() as ChildProcess & {
        stderr: PassThrough
        stdout: PassThrough
        killed: boolean
        exitCode: number | null
      }
      fakeChild.stderr = new PassThrough()
      fakeChild.stdout = new PassThrough()
      fakeChild.killed = false
      fakeChild.exitCode = null
      Object.defineProperty(fakeChild, 'pid', { value: 42424, configurable: true })
      fakeChild.kill = (() => {
        fakeChild.killed = true
        fakeChild.exitCode = 0
        queueMicrotask(() => fakeChild.emit('exit', 0, 'SIGTERM'))
        return true
      }) as ChildProcess['kill']

      const manager = new ManagedBrowserProcessManager({
        baseDataDir: tempBase,
        resolveExecutableFn: () => '/usr/bin/google-chrome',
        spawnFn: (_command, args, options) => {
          capturedShell = options.shell
          capturedArgs = args
          queueMicrotask(() => {
            fakeChild.stderr.write('\nDevTools listening on ws://127.0.0.1:45123/devtools/browser/test-id\n')
          })
          return fakeChild
        },
      })

      // Non-admin runAsUser rejected before spawn
      await expect(
        manager.launch({ launchConfig: { runAsUser: 'sandbox' }, policy: memberPolicy }),
      ).rejects.toThrow(/runAsUser/i)

      const { instance } = await manager.launch({
        launchConfig: { headless: true, proxyServer: 'http://127.0.0.1:8080' },
        policy: memberPolicy,
      })
      expect(capturedShell).toBe(false)
      expect(capturedArgs).toContain('--remote-debugging-port=0')
      expect(capturedArgs).toContain('--headless=new')
      expect(capturedArgs).toContain('--proxy-server=http://127.0.0.1:8080')
      expect(instance.wsUrl).toBe('ws://127.0.0.1:45123/devtools/browser/test-id')
      expect(instance.pid).toBe(42424)

      const stopped = await manager.stop(instance.instanceId)
      expect(stopped).toBe(true)
      expect(manager.listInstances()).toHaveLength(0)
    } finally {
      await rm(tempBase, { recursive: true, force: true })
    }
  })
})
