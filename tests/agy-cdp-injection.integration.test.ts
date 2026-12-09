import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { startAgyCdpInjection } from '../packages/cli/src/launcher/agy-cdp-injection.js'
import { startAgyGatewayServer } from '../packages/cli/src/launcher/agy-gateway-server.js'
import { CdpSession, type CdpTarget } from '../packages/cli/src/launcher/cdp-session.js'

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium-browser',
  '/usr/bin/chromium',
]

const CHROME_BINARY = CHROME_CANDIDATES.find(candidate => existsSync(candidate))

const tempRoots: string[] = []
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.().catch(() => undefined)
  }
  for (const root of tempRoots.splice(0)) {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined)
  }
})

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port
      srv.close(err => (err ? reject(err) : resolve(port)))
    })
  })
}

async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let lastErr: unknown
  while (Date.now() < deadline) {
    try {
      const result = await fn()
      if (result !== undefined) return result
    } catch (err) {
      lastErr = err
    }
    await new Promise(resolve => setTimeout(resolve, 80))
  }
  throw lastErr ?? new Error('Timed out waiting for condition')
}

describe('AGY Electron CDP Injection (Headless Chrome Hub Fixture)', () => {
  it.skipIf(!CHROME_BINARY)(
    'injects bottom-left CordisX modal launcher + 2-level provider/model switcher pill, frames Web Manager despite strict Hub CSP, hot-switches live, survives DOM re-renders, and disposes cleanly',
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'cx-agy-cdp-'))
      tempRoots.push(root)

      // 1. Mock Antigravity Hub HTML with the exact `<meta http-equiv="Content-Security-Policy" content="frame-src 'none'; child-src 'none'">` from Antigravity.app!
      const hubServer = createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(`<!doctype html>
<html data-theme="dark">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="frame-src 'none'; child-src 'none'" />
  <title>Antigravity Hub Fixture</title>
</head>
<body style="background:#141418;color:#fff;margin:0;height:100vh;">
  <div id="hub-app">Antigravity Hub Ready</div>
</body>
</html>`)
      })
      await new Promise<void>(resolve => hubServer.listen(0, '127.0.0.1', resolve))
      cleanups.push(async () => {
        hubServer.closeAllConnections()
        await new Promise<void>(resolve => hubServer.close(() => resolve()))
      })
      const hubOrigin = `http://127.0.0.1:${(hubServer.address() as net.AddressInfo).port}`

      // 2. Mock CordisX Web Manager server with strict `X-Frame-Options: DENY` and `frame-ancestors 'none'`!
      let managerLoads = 0
      const managerServer = createServer((req, res) => {
        managerLoads += 1
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'x-frame-options': 'DENY',
          'content-security-policy': "default-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
        })
        res.end(
          `<!doctype html><meta charset="utf-8"><title>CordisX Manager Live</title>`
            + `<div id="cordisx-web-ready" data-route="${req.url ?? '/'}">CordisX Web Manager Embedded OK</div>`
            + `<script>window.addEventListener('load', () => setTimeout(() => window.parent.postMessage({ type: 'cordisx-test-iframe-ready', text: 'CordisX Web Manager Embedded OK', dockCount: document.querySelectorAll('[data-cordisx-agy-dock]').length, route: ${
              JSON.stringify(req.url ?? '/')
            } }, '*'), 300));</script>`,
        )
      })
      await new Promise<void>(resolve => managerServer.listen(0, '127.0.0.1', resolve))
      cleanups.push(async () => {
        managerServer.closeAllConnections()
        await new Promise<void>(resolve => managerServer.close(() => resolve()))
      })
      const webOrigin = `http://127.0.0.1:${(managerServer.address() as net.AddressInfo).port}`

      // 3. Start real local multi-provider HTTPS gateway
      const configPath = path.join(root, 'config.json')
      await writeFile(
        configPath,
        JSON.stringify({
          ...createDefaultHomeConfig(),
          providers: [
            {
              id: 'fm-ark',
              kind: 'model-service',
              displayName: '字节云方舟（fakemodel）',
              baseUrl: 'https://ark.example/v1',
              apiKeyEnv: 'K',
              protocols: ['openai-responses'],
              models: { codex: ['glm-5.1', 'kimi-k2.5'] },
            },
            {
              id: 'deepseek',
              kind: 'model-service',
              displayName: 'deepseek',
              baseUrl: 'https://api.deepseek.com/v1',
              apiKeyEnv: 'K',
              protocols: ['openai-completions'],
              models: { agy: ['deepseek-chat', 'deepseek-reasoner'] },
            },
            {
              id: 'aiden',
              kind: 'model-service',
              displayName: 'Aiden',
              baseUrl: 'https://aiden.example/v1',
              apiKeyEnv: 'K',
              protocols: ['openai-responses'],
              models: { codex: ['gpt-5.4'] },
            },
          ],
          environmentVariables: [{ name: 'K', value: 'TEST_KEY', enabled: true }],
        }),
        { mode: 0o600 },
      )

      const gateway = await startAgyGatewayServer({
        profileRoot: path.join(root, 'profile'),
        profileId: 'default',
        configPath,
        environment: { HOME: root, CORDISX_HOME: root },
        initialServiceId: 'fm-ark',
        initialModelId: 'glm-5.1',
        getWebOrigin: () => webOrigin,
      })
      cleanups.push(() => gateway.close())

      // 4. Spawn isolated Headless Chrome on a free CDP port
      const debugPort = await freePort()
      const chromeDataDir = path.join(root, 'chrome-profile')
      const chromeStderr: string[] = []
      const chrome = spawn(
        CHROME_BINARY!,
        [
          '--headless=new',
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--remote-debugging-address=127.0.0.1',
          `--remote-debugging-port=${debugPort}`,
          `--user-data-dir=${chromeDataDir}`,
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-gpu',
          `${hubOrigin}/hub`,
        ],
        { stdio: ['ignore', 'ignore', 'pipe'] },
      )
      chrome.stderr?.on('data', chunk => {
        if (chromeStderr.length < 40) chromeStderr.push(String(chunk))
      })
      cleanups.push(async () => {
        if (chrome.exitCode === null) {
          chrome.kill('SIGTERM')
          await new Promise<void>(resolve => {
            const t = setTimeout(() => {
              try {
                chrome.kill('SIGKILL')
              } catch { /* ignored */ }
              resolve()
            }, 3_000)
            chrome.once('exit', () => {
              clearTimeout(t)
              resolve()
            })
          })
        }
      })

      const pageTarget = await waitFor(async () => {
        if (chrome.exitCode !== null) {
          throw new Error(`Headless Chrome exited early (${chrome.exitCode}): ${chromeStderr.join('').slice(-500)}`)
        }
        try {
          const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`)
          if (!res.ok) return undefined
          const list = (await res.json()) as CdpTarget[]
          return list.find(t => t.type === 'page' && t.url?.startsWith(hubOrigin) && t.webSocketDebuggerUrl)
        } catch {
          return undefined
        }
      }, 20_000)

      // 5. Attach `startAgyCdpInjection`!
      const externalOpened: string[] = []
      const injection = await startAgyCdpInjection({
        debugPort,
        getState: force => gateway.getState(force),
        setActiveProvider: sel => gateway.setActiveProvider(sel),
        subscribeState: listener => gateway.subscribe(listener),
        onHubOrigin: origin => gateway.allowEmbedFrameAncestor(origin),
        onExternalOpen: url => externalOpened.push(url),
        pollIntervalMs: 250,
      })
      cleanups.push(() => injection.dispose())

      expect(injection.attachedTargetIds()).toContain(pageTarget.id)

      // Open an independent observer CDP session to inspect DOM & click controls
      const inspector = await CdpSession.connect(pageTarget.webSocketDebuggerUrl!)
      cleanups.push(async () => inspector.close())
      await inspector.send('Runtime.enable')

      const evalJson = async <T>(expression: string): Promise<T> => {
        const res = await inspector.send('Runtime.evaluate', {
          expression: `(() => { ${expression} })()`,
          returnByValue: true,
          awaitPromise: true,
          allowUnsafeEvalBlockedByCSP: true,
        })
        return (res.result as { value: T }).value
      }

      // Verify bottom-left CordisX launcher button + Provider/Model pill with friendly label & brand icon
      const initialDom = await evalJson<{
        hasTrigger: boolean
        serviceText: string
        modelText: string
        brand: string
        iconStartsWithData: boolean
        theme: string
      }>(`
        const trigger = document.querySelector('[data-cordisx-agy-modal-trigger="true"]');
        const pill = document.querySelector('[data-cordisx-agy-provider-pill="true"]');
        const dock = document.querySelector('[data-cordisx-agy-dock="true"]');
        const icon = pill?.querySelector('img');
        return {
          hasTrigger: Boolean(trigger),
          serviceText: pill?.querySelector('.cx-agy-pill-service')?.textContent || '',
          modelText: pill?.querySelector('.cx-agy-pill-model')?.textContent || '',
          brand: icon?.dataset.brand || '',
          iconStartsWithData: (icon?.getAttribute('src') || '').startsWith('data:image/'),
          theme: dock?.getAttribute('data-cx-theme') || '',
        };
      `)
      expect(initialDom).toEqual({
        hasTrigger: true,
        serviceText: '字节云方舟（fakemodel）',
        modelText: 'glm-5.1',
        brand: 'ark',
        iconStartsWithData: true,
        theme: 'dark',
      })

      // Click Provider pill -> select `deepseek` -> click `deepseek-reasoner` -> verify gateway hot-switched!
      await evalJson<void>(`
        document.querySelector('[data-cordisx-agy-provider-pill="true"]').click();
        document.querySelector('[data-cordisx-agy-service-option="deepseek"]').click();
        document.querySelector('[data-cordisx-agy-model-option="deepseek-reasoner"]').click();
      `)

      await waitFor(async () => {
        const state = await gateway.getState()
        return state.active?.serviceId === 'deepseek' && state.active.modelId === 'deepseek-reasoner'
          ? true
          : undefined
      })

      const switchedPill = await waitFor(async () => {
        const info = await evalJson<{ svc: string; model: string; brand: string }>(`
          const pill = document.querySelector('[data-cordisx-agy-provider-pill="true"]');
          return {
            svc: pill?.querySelector('.cx-agy-pill-service')?.textContent || '',
            model: pill?.querySelector('.cx-agy-pill-model')?.textContent || '',
            brand: pill?.querySelector('img')?.dataset.brand || '',
          };
        `)
        return info.svc === 'deepseek' ? info : undefined
      })
      expect(switchedPill).toEqual({
        svc: 'deepseek',
        model: 'deepseek-reasoner',
        brand: 'deepseek',
      })

      // External gateway hot-switch pushes live to the injected pill!
      await gateway.setActiveProvider({ serviceId: 'aiden', modelId: 'gpt-5.4' })
      const pushedPill = await waitFor(async () => {
        const svc = await evalJson<string>(
          `return document.querySelector('.cx-agy-pill-service')?.textContent || '';`,
        )
        return svc === 'Aiden' ? svc : undefined
      })
      expect(pushedPill).toBe('Aiden')

      // Click bottom-left CordisX launcher button -> open keep-alive modal -> verify embedded Web Manager iframe loads despite Hub CSP + X-Frame-Options: DENY!
      await evalJson<void>(`
        window.__testIframeReady = null;
        window.addEventListener('message', (e) => {
          if (e.data && e.data.type === 'cordisx-test-iframe-ready') {
            window.__testIframeReady = e.data;
          }
        });
        document.querySelector('[data-cordisx-agy-modal-trigger="true"]').click();
      `)
      const iframeReady = await waitFor(async () => {
        return await evalJson<{ text: string; route: string } | undefined>(`
          const modal = document.querySelector('[data-cordisx-agy-modal="true"]');
          if (modal?.dataset.open !== 'true') return undefined;
          return window.__testIframeReady || undefined;
        `)
      })
      expect(iframeReady).toMatchObject({
        text: 'CordisX Web Manager Embedded OK',
        route: '/manager/plugins',
        // The dock is injected only into the top-level Hub, never into the embedded Web Manager frame.
        dockCount: 0,
      })
      expect(
        await evalJson<string>(`return document.querySelector('[data-cordisx-agy-modal="true"] iframe')?.src || '';`),
      ).toContain(`${(await gateway.getState()).embedHttpOrigin}/manager/plugins?__cx_embed=`)
      const loadsAfterFirstOpen = managerLoads
      expect(loadsAfterFirstOpen).toBeGreaterThanOrEqual(1)

      // A real browser frame without the per-launch token never reaches the Web Manager.
      await evalJson<void>(`
        window.__testIframeReady = null;
        const rogue = document.createElement('iframe');
        rogue.id = 'cx-test-rogue-frame';
        rogue.src = ${JSON.stringify(`${(await gateway.getState()).embedHttpOrigin}/manager/plugins`)};
        document.body.appendChild(rogue);
      `)
      await new Promise(resolve => setTimeout(resolve, 800))
      expect(await evalJson<unknown>(`return window.__testIframeReady;`)).toBeNull()
      expect(managerLoads).toBe(loadsAfterFirstOpen)
      await evalJson<void>(`document.getElementById('cx-test-rogue-frame')?.remove();`)

      // Press Escape to close modal, then reopen and verify keep-alive iframe did NOT reload!
      await evalJson<void>(`
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      `)
      expect(
        await evalJson<string>(`return document.querySelector('[data-cordisx-agy-modal="true"]')?.dataset.open || '';`),
      ).toBe('false')

      await evalJson<void>(`document.querySelector('[data-cordisx-agy-modal-trigger="true"]').click();`)
      expect(
        await evalJson<string>(`return document.querySelector('[data-cordisx-agy-modal="true"]')?.dataset.open || '';`),
      ).toBe('true')
      expect(managerLoads).toBe(loadsAfterFirstOpen)

      // Click "在浏览器中打开" and verify bridge receives `open-external` with real `webOrigin`!
      await evalJson<void>(`document.querySelector('[data-cordisx-agy-open-external="true"]').click();`)
      await waitFor(async () => (externalOpened.length > 0 ? true : undefined))
      expect(externalOpened[0]).toBe(`${webOrigin}/manager/plugins`)

      // Simulate SPA body wipe -> verify MutationObserver re-anchors dock with zero duplicates!
      await evalJson<void>(`document.body.innerHTML = '<div id="rehydrated">New Body</div>';`)
      const dockCount = await waitFor(async () => {
        const count = await evalJson<number>(
          `return document.querySelectorAll('[data-cordisx-agy-dock="true"]').length;`,
        )
        return count === 1 ? count : undefined
      })
      expect(dockCount).toBe(1)

      // Dispose injection and verify 100% of injected DOM and styles are removed!
      await injection.dispose()
      const remaining = await evalJson<number>(`
        return document.querySelectorAll('[data-cordisx-agy-dock="true"], [data-cordisx-agy-modal="true"], #cordisx-agy-desktop-styles').length;
      `)
      expect(remaining).toBe(0)
    },
    30_000,
  )
})
