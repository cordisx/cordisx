import { accessSync, constants } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type { ChildProcess } from 'node:child_process'
import { build } from 'esbuild'
import { expect, it } from 'vitest'
import { buildManagerStyles } from '../packages/cli/scripts/build-manager-styles.mjs'
import { CdpClient, stopChrome } from './fixtures/native-browser-cdp.js'
import { launchChrome, waitForChromeTarget } from './fixtures/native-browser-launch.js'

const chrome = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ...(process.env.PATH ?? '').split(path.delimiter).flatMap(directory =>
    ['google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser'].map(name => path.join(directory, name))
  ),
].find(candidate => {
  if (!candidate || !path.isAbsolute(candidate)) return false
  try {
    accessSync(candidate, constants.X_OK)
    return true
  } catch {
    return false
  }
})

interface LayoutMetrics {
  readonly viewportWidth: number
  readonly viewportHeight: number
  readonly scrollWidth: number
  readonly navRect: {
    readonly top: number
    readonly bottom: number
    readonly left: number
    readonly right: number
    readonly width: number
    readonly height: number
  }
  readonly mainRect: {
    readonly top: number
    readonly bottom: number
    readonly left: number
    readonly right: number
    readonly width: number
    readonly height: number
  }
  readonly navDirection: string
  readonly listDirection: string
  readonly listOverflowX: string
  readonly railOrientation: string | null
  readonly itemTops: readonly number[]
  readonly itemLefts: readonly number[]
  readonly settingsOpen: boolean
  readonly settingsRect: {
    readonly top: number
    readonly bottom: number
    readonly left: number
    readonly right: number
    readonly width: number
    readonly height: number
  } | null
}

async function setViewport(cdp: CdpClient, width: number, height: number, scale = 2): Promise<void> {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: scale,
    mobile: width <= 760,
  })
}

async function captureIfRequested(cdp: CdpClient, name: string): Promise<void> {
  const dir = process.env.CORDISX_BOTTOM_NAV_SCREENSHOT_DIR
  if (!dir) return
  await mkdir(dir, { recursive: true })
  const shot = await cdp.send<{ data?: string }>('Page.captureScreenshot', { format: 'png' })
  if (typeof shot.data === 'string') {
    await writeFile(path.join(dir, `${name}.png`), Buffer.from(shot.data, 'base64'))
  }
}

async function readMetrics(cdp: CdpClient): Promise<LayoutMetrics> {
  return await cdp.evaluate<LayoutMetrics>(`(() => {
    const nav = document.querySelector('nav[aria-label="应用"]');
    const main = document.querySelector('.cxr-main');
    const list = nav?.querySelector('.cxr-application-list');
    const settings = document.querySelector('.cxr-standalone-settings');
    const navRect = nav.getBoundingClientRect();
    const mainRect = main.getBoundingClientRect();
    const navStyle = getComputedStyle(nav);
    const listStyle = getComputedStyle(list);
    const buttons = [...nav.querySelectorAll('button.cxr-application-action')];
    const settingsRect = settings && getComputedStyle(settings).visibility !== 'hidden'
      ? settings.getBoundingClientRect()
      : null;
    const round = r => ({
      top: Math.round(r.top),
      bottom: Math.round(r.bottom),
      left: Math.round(r.left),
      right: Math.round(r.right),
      width: Math.round(r.width),
      height: Math.round(r.height),
    });
    return {
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      scrollWidth: document.documentElement.scrollWidth,
      navRect: round(navRect),
      mainRect: round(mainRect),
      navDirection: navStyle.flexDirection,
      listDirection: listStyle.flexDirection,
      listOverflowX: listStyle.overflowX,
      railOrientation: nav.getAttribute('data-rail-orientation'),
      itemTops: buttons.map(b => Math.round(b.getBoundingClientRect().top)),
      itemLefts: buttons.map(b => Math.round(b.getBoundingClientRect().left)),
      settingsOpen: settings?.getAttribute('data-mobile-open') === 'true',
      settingsRect: settingsRect ? round(settingsRect) : null,
    };
  })()`)
}

it.skipIf(chrome === undefined)(
  'moves the Standalone app rail to a horizontal bottom bar on narrow viewports while preserving desktop rail layout',
  async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'cordisx-bottom-nav-browser-'))
    const server = createServer()
    let browser: ChildProcess | undefined
    let cdp: CdpClient | undefined
    try {
      const stylesheet = path.join(directory, 'manager-host.css')
      await buildManagerStyles(stylesheet)
      const css = await readFile(stylesheet)
      const managerFramePath = path.resolve('packages/cli/src/renderer/manager/components/ManagerFrame.tsx')
      const standaloneNavPath = path.resolve('packages/cli/src/renderer/manager/components/StandaloneNavigation.tsx')
      const managerHeaderPath = path.resolve('packages/cli/src/renderer/manager/components/ManagerHeader.tsx')
      const hostThemePath = path.resolve('packages/cli/src/renderer/host-theme.ts')

      const bundle = await build({
        stdin: {
          contents: `
          import React, { useState } from 'react';
          import { createRoot } from 'react-dom/client';
          import { HostThemeProjection } from ${JSON.stringify(hostThemePath)};
          import { ManagerFrame } from ${JSON.stringify(managerFramePath)};
          import { StandaloneNavigation, standaloneRailOnly } from ${JSON.stringify(standaloneNavPath)};
          import { ManagerHeader } from ${JSON.stringify(managerHeaderPath)};

          const makeItem = (id, title, icon, order) => ({
            id,
            owner: id.split(':')[0],
            group: 'after-settings',
            navigationGroup: 'collaboration',
            order,
            disabled: false,
            title,
            description: '',
            pageTitle: title,
            pageDescription: '',
            icon,
            route: { id: 'page' },
          });

          const defaultItems = [
            makeItem('conversations:chat', '对话', 'host:chat', 10),
            makeItem('chatroom:lobby', '聊天室', 'host:group', 20),
            makeItem('trace:inspector', 'Trace', 'host:activity', 30),
          ];

          const manyItems = [
            ...defaultItems,
            ...Array.from({ length: 18 }, (_, index) =>
              makeItem(\`extra-\${index + 1}:page\`, \`应用 \${index + 1}\`, 'host:plugins', 40 + index)
            ),
          ];

          function DemoApp() {
            const [route, setRoute] = useState({ kind: 'manager-content', id: 'conversations:chat', reference: { id: 'page' } });
            const [itemCount, setItemCount] = useState('default');
            const [mobileNavOpen, setMobileNavOpen] = useState(false);
            const [compact, setCompact] = useState(() => window.matchMedia('(max-width: 760px)').matches);
            React.useEffect(() => {
              const media = window.matchMedia('(max-width: 760px)');
              const sync = () => setCompact(media.matches);
              sync();
              media.addEventListener('change', sync);
              return () => media.removeEventListener('change', sync);
            }, []);
            const items = itemCount === 'many' ? manyItems : defaultItems;
            const inSettings = route.kind !== 'manager-content' && !(route.kind === 'primary' && route.page === 'about');
            const mobileNavAvailable = inSettings && compact;
            const effectiveMobileNavOpen = mobileNavAvailable && mobileNavOpen;
            React.useEffect(() => {
              if (!mobileNavAvailable && mobileNavOpen) setMobileNavOpen(false);
            }, [mobileNavAvailable, mobileNavOpen]);
            const snapshot = {
              version: '1.1.1',
              plugins: [],
              registrations: [],
              commands: [],
              navigation: { routes: [], pages: [], outlets: [] },
              localization: { locale: 'zh-CN', direction: 'ltr', version: 1 },
              localeCatalogs: [],
              localizationDiagnostics: [],
              permissions: [],
              settingsNavigationItems: items,
              platform: {
                hostId: 'standalone',
                hostName: 'CordisX',
                mode: 'standalone',
                supportedCapabilities: [],
                diagnostics: [],
                secondConnectionCreated: false,
                rawBridgeExposed: false,
              },
            };
            const router = {
              route,
              navigate: setRoute,
              replace: setRoute,
              openDetail: (_root, detail) => setRoute(detail),
              back: () => setRoute({ kind: 'primary', page: 'plugins' }),
              capture: () => [route],
              restore: history => setRoute(history.at(-1) ?? { kind: 'primary', page: 'plugins' }),
            };
            const model = { managerContentPresentation: () => undefined };
            globalThis.__setRoute = next => setRoute(next);
            globalThis.__setItemCount = next => setItemCount(next);

            return React.createElement(
              ManagerFrame,
              {
                standaloneMode: true,
                standaloneApplication: standaloneRailOnly(snapshot, route),
                mobileNavOpen: effectiveMobileNavOpen,
                onCloseMobileNav: () => setMobileNavOpen(false),
                workspaceMode: false,
                open: true,
                surface: 'modal',
                locale: 'zh-CN',
                sidebar: React.createElement(StandaloneNavigation, {
                  snapshot,
                  router,
                  mobileNavOpen: effectiveMobileNavOpen,
                  onMobileNavOpenChange: setMobileNavOpen,
                }),
                header: React.createElement(ManagerHeader, {
                  router,
                  snapshot,
                  model,
                  surface: 'modal',
                  standaloneMode: true,
                  workspaceMode: false,
                  mobileNavAvailable,
                  mobileNavOpen: effectiveMobileNavOpen,
                  onToggleMobileNav: () => setMobileNavOpen(open => !open),
                }),
              },
              React.createElement(
                'div',
                { className: 'cxr-content', style: { padding: '16px' } },
                React.createElement(
                  'div',
                  {
                    style: {
                      border: '1px solid var(--cx-border)',
                      borderRadius: '12px',
                      padding: '16px',
                      background: 'var(--cx-surface-raised)',
                    },
                  },
                  React.createElement('h2', { style: { margin: '0 0 8px', fontSize: '15px' } },
                    route.kind === 'manager-content' ? 'Standalone App Surface' : 'Standalone Settings Surface'
                  ),
                  React.createElement('p', { style: { margin: 0, color: 'var(--cx-muted)' } },
                    'Responsive Standalone Web Manager chrome verification fixture.'
                  )
                )
              )
            );
          }

          const rootSeat = document.getElementById('seat');
          const themeProjection = new HostThemeProjection(document);
          themeProjection.attach(rootSeat);
          globalThis.__setTheme = theme => {
            document.documentElement.setAttribute('data-theme', theme);
          };
          createRoot(rootSeat).render(React.createElement(DemoApp));
          globalThis.__mounted = true;
        `,
          resolveDir: process.cwd(),
          sourcefile: 'bottom-nav-fixture.tsx',
          loader: 'tsx',
        },
        bundle: true,
        format: 'esm',
        platform: 'browser',
        loader: { '.css': 'text', '.svg': 'text', '.png': 'dataurl' },
        define: { 'process.env.NODE_ENV': '"production"' },
        write: false,
      })

      server.on('request', (request, response) => {
        if (request.url === '/') {
          response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          response.end(
            '<!doctype html><html lang="zh-CN" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><link rel="stylesheet" href="/manager-host.css"></head><body style="margin:0"><div id="seat" class="cxr-root" data-manager-surface="standalone"></div><script type="module" src="/fixture.js"></script></body></html>',
          )
        } else if (request.url === '/manager-host.css') {
          response.writeHead(200, { 'content-type': 'text/css; charset=utf-8' })
          response.end(css)
        } else if (request.url === '/fixture.js') {
          response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
          response.end(bundle.outputFiles[0]!.contents)
        } else {
          response.writeHead(404)
          response.end()
        }
      })

      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      const launched = launchChrome(chrome!, directory)
      browser = launched.browser
      cdp = await CdpClient.connect(await waitForChromeTarget(directory, browser, launched.stderr))
      await cdp.send('Page.enable')
      await setViewport(cdp, 430, 844)
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` })
      await expect.poll(() => cdp!.evaluate('globalThis.__mounted === true')).toBe(true)
      await expect.poll(() =>
        cdp!.evaluate('document.querySelector("nav[aria-label=\\"应用\\"]")?.getAttribute("data-rail-orientation")')
      ).toBe('horizontal')

      // 1. Narrow mobile 430x844 (dark) — Application route
      const narrowDarkApp = await readMetrics(cdp)
      expect(narrowDarkApp.navDirection).toBe('row')
      expect(narrowDarkApp.listDirection).toBe('row')
      expect(narrowDarkApp.listOverflowX).toBe('auto')
      expect(narrowDarkApp.railOrientation).toBe('horizontal')
      expect(narrowDarkApp.navRect.top).toBeGreaterThanOrEqual(narrowDarkApp.mainRect.bottom - 1)
      expect(narrowDarkApp.navRect.bottom).toBe(844)
      expect(narrowDarkApp.navRect.left).toBe(0)
      expect(narrowDarkApp.navRect.width).toBe(430)
      expect(narrowDarkApp.mainRect.left).toBe(0)
      expect(narrowDarkApp.mainRect.width).toBe(430)
      expect(narrowDarkApp.scrollWidth).toBe(430)
      // All buttons align on the same horizontal row, left-to-right.
      expect(new Set(narrowDarkApp.itemTops).size).toBe(1)
      for (let index = 1; index < narrowDarkApp.itemLefts.length; index++) {
        expect(narrowDarkApp.itemLefts[index]!).toBeGreaterThan(narrowDarkApp.itemLefts[index - 1]!)
      }
      await captureIfRequested(cdp, '01-narrow-430-dark-app')

      // 2. Narrow mobile 430x844 (light) — Application route
      await cdp.evaluate('globalThis.__setTheme("light")')
      await expect.poll(() => cdp!.evaluate('document.getElementById("seat").getAttribute("data-cordisx-app-theme")'))
        .toBe('light')
      await captureIfRequested(cdp, '02-narrow-430-light-app')

      // 3. Narrow mobile 430x844 (dark) — switching from App to Settings lands with drawer CLOSED
      await cdp.evaluate('globalThis.__setTheme("dark")')
      await expect.poll(() => cdp!.evaluate('document.getElementById("seat").getAttribute("data-cordisx-app-theme")'))
        .toBe('dark')
      await cdp.evaluate('document.querySelector("[data-standalone-settings-trigger=\\"true\\"]").click()')
      await expect.poll(() =>
        cdp!.evaluate('document.querySelector(".cxr-standalone-settings")?.getAttribute("data-mobile-open")')
      ).toBe('false')
      expect(await cdp.evaluate('document.querySelector("[data-mobile-nav-toggle=\\"true\\"]") !== null')).toBe(true)

      // Open left push-drawer via left header toggle button
      await cdp.evaluate('document.querySelector("[data-mobile-nav-toggle=\\"true\\"]").click()')
      await expect.poll(() =>
        cdp!.evaluate('document.querySelector(".cxr-standalone-settings")?.getAttribute("data-mobile-open")')
      ).toBe('true')
      await new Promise(resolve => setTimeout(resolve, 300))
      const narrowSettingsOpen = await readMetrics(cdp)
      expect(narrowSettingsOpen.navRect.top).toBeGreaterThanOrEqual(narrowSettingsOpen.viewportHeight - 60)
      expect(narrowSettingsOpen.settingsOpen).toBe(true)
      expect(narrowSettingsOpen.settingsRect).not.toBeNull()
      expect(narrowSettingsOpen.settingsRect!.left).toBe(0)
      expect(narrowSettingsOpen.settingsRect!.top).toBe(0)
      expect(narrowSettingsOpen.settingsRect!.width).toBe(272)
      // Main pane shifts right by drawer width; drawer sits cleanly above the bottom rail.
      expect(narrowSettingsOpen.mainRect.left).toBe(272)
      expect(narrowSettingsOpen.settingsRect!.bottom).toBeLessThanOrEqual(narrowSettingsOpen.navRect.top + 1)
      expect(narrowSettingsOpen.scrollWidth).toBe(430)
      await captureIfRequested(cdp, '03-narrow-430-dark-settings-open')

      // Switch to light mode with Settings drawer open
      await cdp.evaluate('globalThis.__setTheme("light")')
      await expect.poll(() => cdp!.evaluate('document.getElementById("seat").getAttribute("data-cordisx-app-theme")'))
        .toBe('light')
      await captureIfRequested(cdp, '04-narrow-430-light-settings-open')

      // Close Settings drawer by tapping the scrim
      await cdp.evaluate('document.querySelector(".cxr-mobile-nav-scrim").click()')
      await expect.poll(() =>
        cdp!.evaluate('document.querySelector(".cxr-standalone-settings")?.getAttribute("data-mobile-open")')
      ).toBe('false')
      await new Promise(resolve => setTimeout(resolve, 300))
      const narrowSettingsClosed = await readMetrics(cdp)
      expect(narrowSettingsClosed.settingsRect).toBeNull()
      expect(narrowSettingsClosed.mainRect.left).toBe(0)
      expect(narrowSettingsClosed.mainRect.width).toBe(430)

      // 4. Narrow 640x800 (dark) — App route with many plugins (horizontal scroll inside list, zero page overflow)
      await cdp.evaluate('globalThis.__setTheme("dark")')
      await cdp.evaluate(
        'globalThis.__setRoute({ kind: "manager-content", id: "conversations:chat", reference: { id: "page" } })',
      )
      await cdp.evaluate('globalThis.__setItemCount("many")')
      await setViewport(cdp, 640, 800)
      await expect.poll(() => cdp!.evaluate('window.innerWidth')).toBe(640)
      const narrow640Many = await readMetrics(cdp)
      expect(narrow640Many.navDirection).toBe('row')
      expect(narrow640Many.navRect.top).toBeGreaterThanOrEqual(narrow640Many.mainRect.bottom - 1)
      expect(narrow640Many.navRect.width).toBe(640)
      expect(narrow640Many.mainRect.width).toBe(640)
      expect(narrow640Many.scrollWidth).toBe(640)
      const listScrollable = await cdp.evaluate<boolean>(`(() => {
      const list = document.querySelector('.cxr-application-list');
      const first = list.firstElementChild;
      return list.scrollWidth > list.clientWidth && first.getBoundingClientRect().left >= list.getBoundingClientRect().left;
    })()`)
      expect(listScrollable).toBe(true)
      await captureIfRequested(cdp, '05-narrow-640-dark-many-apps')

      // 5. Wide desktop 1280x800 (dark & light) — Left vertical rail preserved 100%
      await cdp.evaluate('globalThis.__setItemCount("default")')
      await setViewport(cdp, 1280, 800)
      await expect.poll(() =>
        cdp!.evaluate('document.querySelector("nav[aria-label=\\"应用\\"]")?.getAttribute("data-rail-orientation")')
      ).toBe('vertical')
      const wideDesktop = await readMetrics(cdp)
      expect(wideDesktop.navDirection).toBe('column')
      expect(wideDesktop.listDirection).toBe('column')
      expect(wideDesktop.railOrientation).toBe('vertical')
      expect(wideDesktop.navRect.left).toBe(0)
      expect(wideDesktop.navRect.top).toBe(0)
      expect(wideDesktop.navRect.width).toBe(64)
      expect(wideDesktop.navRect.height).toBe(800)
      expect(wideDesktop.mainRect.left).toBe(64)
      expect(wideDesktop.mainRect.width).toBe(1280 - 64)
      expect(wideDesktop.scrollWidth).toBe(1280)
      await captureIfRequested(cdp, '06-wide-1280-dark-app')

      await cdp.evaluate('globalThis.__setTheme("light")')
      await expect.poll(() => cdp!.evaluate('document.getElementById("seat").getAttribute("data-cordisx-app-theme")'))
        .toBe('light')
      await captureIfRequested(cdp, '07-wide-1280-light-app')
    } finally {
      await cdp?.close()
      if (browser !== undefined) await stopChrome(browser)
      server.closeAllConnections()
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
      await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  },
  90_000,
)
