import { accessSync, constants } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { ChildProcess } from 'node:child_process'
import { expect, it } from 'vitest'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'
import { CdpClient, stopChrome } from './fixtures/native-browser-cdp.js'
import { launchChrome, waitForChromeTarget } from './fixtures/native-browser-launch.js'

function chromeExecutable(): string | undefined {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ...(process.env.PATH ?? '').split(path.delimiter).flatMap(directory =>
      ['google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser'].map(name => path.join(directory, name))
    ),
  ]
  return candidates.find(candidate => {
    if (candidate === undefined || !path.isAbsolute(candidate)) return false
    try {
      accessSync(candidate, constants.X_OK)
      return true
    } catch {
      return false
    }
  })
}

const chrome = chromeExecutable()

it.skipIf(chrome === undefined)(
  'verifies installable Web App Manifest, active Service Worker, zero CSP errors, and offline fallback in Headless Chrome',
  async () => {
    let web: Awaited<ReturnType<typeof startManagerWeb>> | undefined = await startManagerWeb(
      {
        appId: 'codex',
        profileId: 'pwa-browser-fixture',
        generation: 'owner-1',
        isCurrent: async () => true,
        request: async () => ({ status: 'unavailable' }),
      } as unknown as Parameters<typeof startManagerWeb>[0],
    )
    const origin = web.origin
    const profile = await mkdtemp(path.join(os.tmpdir(), 'cx-manager-pwa-browser-'))
    let browser: ChildProcess | undefined
    let client: CdpClient | undefined
    try {
      const launched = launchChrome(chrome!, profile)
      browser = launched.browser
      const socketUrl = await waitForChromeTarget(profile, browser, launched.stderr)
      client = await CdpClient.connect(socketUrl)
      await client.send('Page.enable')
      await client.send('Runtime.enable')
      await client.send('Security.enable').catch(() => undefined)

      await client.send('Page.navigate', { url: `${origin}/` })
      await expect.poll(() => client!.evaluate('document.readyState')).toBe('complete')

      const swState = await client.evaluate<{
        readonly scope: string
        readonly scriptURL: string
        readonly state: string
      }>(
        `(async () => {
          const registration = await navigator.serviceWorker.ready;
          return {
            scope: registration.scope,
            scriptURL: registration.active?.scriptURL ?? '',
            state: registration.active?.state ?? '',
          };
        })()`,
      )
      expect(swState).toEqual({
        scope: `${origin}/`,
        scriptURL: `${origin}/manager-resource-worker.js`,
        state: 'activated',
      })

      const manifestResult = await client.send('Page.getAppManifest') as {
        readonly url: string
        readonly errors: readonly unknown[]
        readonly data?: string
        readonly manifest?: {
          readonly id?: string
          readonly startUrl?: string
          readonly scope?: string
          readonly display?: string
          readonly icons?: ReadonlyArray<{ readonly src: string; readonly sizes?: string }>
        }
      }
      expect(manifestResult.url).toBe(`${origin}/manifest.webmanifest`)
      expect(manifestResult.errors).toEqual([])
      const parsed = JSON.parse(manifestResult.data ?? '{}') as {
        readonly start_url?: string
        readonly scope?: string
        readonly display?: string
        readonly icons?: ReadonlyArray<{ readonly src: string; readonly sizes: string; readonly purpose: string }>
      }
      expect(parsed.start_url).toBe('/')
      expect(parsed.scope).toBe('/')
      expect(parsed.display).toBe('standalone')
      expect(parsed.icons).toEqual([
        { src: '/pwa-icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/pwa-icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: '/pwa-icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ])

      const iconChecks = await client.evaluate<
        Array<{ readonly src: string; readonly ok: boolean; readonly width: number; readonly height: number }>
      >(
        `(async () => {
          const srcs = ['/pwa-icon-192.png', '/pwa-icon-512.png', '/pwa-icon-maskable-512.png', '/apple-touch-icon.png'];
          return await Promise.all(srcs.map(src => new Promise(resolve => {
            const img = new Image();
            img.onload = () => resolve({ src, ok: true, width: img.naturalWidth, height: img.naturalHeight });
            img.onerror = () => resolve({ src, ok: false, width: 0, height: 0 });
            img.src = src;
          })));
        })()`,
      )
      expect(iconChecks).toEqual([
        { src: '/pwa-icon-192.png', ok: true, width: 192, height: 192 },
        { src: '/pwa-icon-512.png', ok: true, width: 512, height: 512 },
        { src: '/pwa-icon-maskable-512.png', ok: true, width: 512, height: 512 },
        { src: '/apple-touch-icon.png', ok: true, width: 180, height: 180 },
      ])

      const exceptions = client.diagnostics.filter(item =>
        (item as { readonly method?: string }).method === 'Runtime.exceptionThrown'
      )
      const consoleErrors = client.diagnostics.filter(item => {
        const entry = item as { readonly method?: string; readonly params?: { readonly type?: string } }
        return entry.method === 'Runtime.consoleAPICalled' && entry.params?.type === 'error'
      })
      expect(exceptions).toEqual([])
      expect(consoleErrors).toEqual([])

      // Stop the local server and verify the active SW serves the localized offline recovery shell.
      await web.close()
      web = undefined
      await client.send('Page.navigate', { url: `${origin}/` })
      await expect.poll(() => client!.evaluate<string>('document.body?.innerText ?? ""')).toContain(
        'CordisX 服务暂时不可用',
      )
      expect(await client.evaluate<string>('document.querySelector("a.retry")?.getAttribute("href") ?? ""')).toBe('')
    } finally {
      await client?.close().catch(() => undefined)
      if (browser !== undefined) await stopChrome(browser)
      await web?.close().catch(() => undefined)
      await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  },
  45_000,
)
