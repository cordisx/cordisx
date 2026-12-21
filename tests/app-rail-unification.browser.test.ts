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

interface RailMetrics {
  readonly railRect: { top: number; bottom: number; left: number; right: number; width: number; height: number }
  readonly headerRect: { top: number; bottom: number; left: number; right: number; width: number; height: number }
  readonly railGap: number
  readonly listGap: number
  readonly utilGap: number
  readonly railPadLeft: number
  readonly railPadRight: number
  readonly brandRect: { top: number; bottom: number; left: number; right: number; width: number; height: number }
  readonly brandRadius: number
  readonly brandMarkSize: number
  readonly brandDivider: { top: number; bottom: number; width: number; height: number }
  readonly listRect: { top: number; bottom: number; left: number; right: number; width: number; height: number }
  readonly activeRect: { top: number; bottom: number; left: number; right: number; width: number; height: number }
  readonly activeRadius: number
  readonly activeIconSize: number
  readonly activeIndicator: {
    top: number
    bottom: number
    left: number
    width: number
    height: number
  }
  readonly accountBtnRect: { left: number; right: number; width: number; height: number }
  readonly accountBtnRadius: number
  readonly accountFallbackBorder: number
  readonly accountFallbackBg: string
  readonly settingsBtnRect: { left: number; right: number; width: number; height: number }
  readonly settingsBtnRadius: number
  readonly headerLeadRect: { left: number; width: number; height: number }
  readonly headerTrailRect: { right: number; width: number; height: number }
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
  const dir = process.env.CORDISX_APP_RAIL_SCREENSHOT_DIR
  if (!dir) return
  await mkdir(dir, { recursive: true })
  const shot = await cdp.send<{ data?: string }>('Page.captureScreenshot', { format: 'png' })
  if (typeof shot.data === 'string') {
    await writeFile(path.join(dir, `${name}.png`), Buffer.from(shot.data, 'base64'))
  }
}

async function readMetrics(cdp: CdpClient): Promise<RailMetrics> {
  return await cdp.evaluate<RailMetrics>(`(() => {
    const nav = document.querySelector('nav[aria-label="应用"]');
    const list = nav.querySelector('.cxr-application-list');
    const util = nav.querySelector('.cxr-application-utilities');
    const header = document.querySelector('.cxr-header');
    const brand = nav.querySelector('.cxr-application-brand');
    const brandAfter = getComputedStyle(brand, '::after');
    const brandMark = brand.querySelector('.cxr-brand-mark');
    const active = nav.querySelector('.cxr-application-list button[aria-current="page"]');
    const activeIcon = active.querySelector('.cordisx-host-icon');
    const activeBefore = getComputedStyle(active, '::before');
    const accountBtn = nav.querySelector('[data-standalone-account-trigger="true"]');
    const accountFallback = accountBtn.querySelector('.cxr-account-avatar-fallback--local');
    const settingsBtn = nav.querySelector('[data-standalone-settings-trigger="true"]');
    const headerLead = header.querySelector('.cxr-header-seat');
    const headerTrail = header.querySelector('.cxr-titlebar-actions > :last-child');
    const rr = el => {
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };
    };
    const activeR = active.getBoundingClientRect();
    const parsePx = v => parseFloat(v) || 0;
    const beforeTopOffset = activeBefore.top === 'auto' ? NaN : parsePx(activeBefore.top);
    const beforeBottomOffset = activeBefore.bottom === 'auto' ? NaN : parsePx(activeBefore.bottom);
    const beforeLeftOffset = activeBefore.left === 'auto' ? NaN : parsePx(activeBefore.left);
    const beforeHeight = parsePx(activeBefore.height);
    const beforeWidth = parsePx(activeBefore.width);
    const indicatorTop = !Number.isNaN(beforeTopOffset)
      ? activeR.top + beforeTopOffset
      : activeR.bottom - beforeBottomOffset - beforeHeight;
    const indicatorBottom = indicatorTop + beforeHeight;
    const indicatorLeft = !Number.isNaN(beforeLeftOffset) ? activeR.left + beforeLeftOffset : activeR.left;
    const brandR = brand.getBoundingClientRect();
    const afterBottomOffset = brandAfter.bottom === 'auto' ? NaN : parsePx(brandAfter.bottom);
    const afterHeight = parsePx(brandAfter.height);
    const afterWidth = parsePx(brandAfter.width);
    const dividerBottom = !Number.isNaN(afterBottomOffset) ? brandR.bottom - afterBottomOffset : brandR.bottom;
    const dividerTop = dividerBottom - afterHeight;
    const navS = getComputedStyle(nav);
    const fbS = accountFallback ? getComputedStyle(accountFallback) : null;
    return {
      railRect: rr(nav),
      headerRect: rr(header),
      railGap: parsePx(navS.gap),
      listGap: parsePx(getComputedStyle(list).gap),
      utilGap: parsePx(getComputedStyle(util).gap),
      railPadLeft: parsePx(navS.paddingLeft),
      railPadRight: parsePx(navS.paddingRight),
      brandRect: rr(brand),
      brandRadius: parsePx(getComputedStyle(brand).borderTopLeftRadius),
      brandMarkSize: brandMark.getBoundingClientRect().width,
      brandDivider: {
        top: Math.round(dividerTop * 10) / 10,
        bottom: Math.round(dividerBottom * 10) / 10,
        width: afterWidth,
        height: afterHeight,
      },
      listRect: rr(list),
      activeRect: rr(active),
      activeRadius: parsePx(getComputedStyle(active).borderTopLeftRadius),
      activeIconSize: activeIcon.getBoundingClientRect().width,
      activeIndicator: {
        top: Math.round(indicatorTop * 10) / 10,
        bottom: Math.round(indicatorBottom * 10) / 10,
        left: Math.round(indicatorLeft * 10) / 10,
        width: beforeWidth,
        height: beforeHeight,
      },
      accountBtnRect: rr(accountBtn),
      accountBtnRadius: parsePx(getComputedStyle(accountBtn).borderTopLeftRadius),
      accountFallbackBorder: fbS ? parsePx(fbS.borderTopWidth) : 0,
      accountFallbackBg: fbS ? fbS.backgroundColor : 'none',
      settingsBtnRect: rr(settingsBtn),
      settingsBtnRadius: parsePx(getComputedStyle(settingsBtn).borderTopLeftRadius),
      headerLeadRect: rr(headerLead),
      headerTrailRect: rr(headerTrail),
    };
  })()`)
}

it.skipIf(chrome === undefined)(
  'unifies outer app rail controls with header action buttons across top, bottom, left, and mobile layouts',
  async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'cordisx-app-rail-unify-'))
    const server = createServer()
    let browser: ChildProcess | undefined
    let cdp: CdpClient | undefined
    try {
      const stylesheet = path.join(directory, 'manager-host.css')
      await buildManagerStyles(stylesheet)
      const css = await readFile(stylesheet)
      const managerFramePath = path.resolve('packages/cli/src/renderer/manager/components/ManagerFrame.tsx')
      const standaloneNavPath = path.resolve('packages/cli/src/renderer/manager/components/StandaloneNavigation.tsx')
      const hostThemePath = path.resolve('packages/cli/src/renderer/host-theme.ts')
      const hostIconPath = path.resolve('packages/cli/src/renderer/host-ui/HostIcon.tsx')
      const uiPrefsPath = path.resolve('packages/cli/src/renderer/manager/model/ui-preferences.ts')

      const bundle = await build({
        stdin: {
          contents: `
          import React, { useState } from 'react';
          import { createRoot } from 'react-dom/client';
          import { HostThemeProjection } from ${JSON.stringify(hostThemePath)};
          import { HostIcon } from ${JSON.stringify(hostIconPath)};
          import { ManagerFrame } from ${JSON.stringify(managerFramePath)};
          import { StandaloneNavigation, standaloneRailOnly } from ${JSON.stringify(standaloneNavPath)};
          import { MANAGER_UI_PREFERENCES_KEY } from ${JSON.stringify(uiPrefsPath)};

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

          const items = [
            makeItem('conversations:chat', '对话', 'host:chat', 10),
            makeItem('chatroom:lobby', '聊天室', 'host:group', 20),
            makeItem('trace:inspector', 'Trace', 'host:activity', 30),
          ];

          function DemoApp() {
            const [navPosition, setNavPosition] = useState('top');
            const [route, setRoute] = useState({ kind: 'manager-content', id: 'conversations:chat', reference: { id: 'page' } });
            const snapshot = {
              version: '1.3.3',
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
            globalThis.__setNavPosition = next => {
              localStorage.setItem(MANAGER_UI_PREFERENCES_KEY, JSON.stringify({ appRailPosition: next }));
              setNavPosition(next);
            };
            globalThis.__setTheme = theme => {
              document.documentElement.setAttribute('data-theme', theme);
            };
            // Trigger initial storage preference read.
            if (!localStorage.getItem(MANAGER_UI_PREFERENCES_KEY)) {
              localStorage.setItem(MANAGER_UI_PREFERENCES_KEY, JSON.stringify({ appRailPosition: 'top' }));
            }

            const header = React.createElement(
              'header',
              { className: 'cxr-header' },
              React.createElement(
                'div',
                { className: 'cxr-header-seat' },
                React.createElement(
                  'button',
                  { type: 'button', className: 'cxr-header-back', 'aria-label': '展开侧栏' },
                  React.createElement(HostIcon, { token: 'host:panel-left', surfaceToken: 'host:panel-left', size: 16 }),
                ),
              ),
              React.createElement('h1', { className: 'cxr-heading', style: { margin: 0, fontSize: '15px', fontWeight: 600 } }, 'miniapp agent  /  对话'),
              React.createElement(
                'div',
                { className: 'cxr-titlebar-actions' },
                React.createElement(
                  'button',
                  { type: 'button', className: 'cxr-ui-icon-action', 'aria-label': '置顶' },
                  React.createElement(HostIcon, { token: 'host:pin', surfaceToken: 'host:pin', size: 16 }),
                ),
                React.createElement(
                  'button',
                  { type: 'button', className: 'cxr-ui-icon-action', 'aria-label': 'Trace' },
                  React.createElement(HostIcon, { token: 'host:activity', surfaceToken: 'host:activity', size: 16 }),
                ),
                React.createElement(
                  'button',
                  { type: 'button', className: 'cxr-ui-icon-action', 'aria-label': '更多' },
                  React.createElement(HostIcon, { token: 'more', size: 16 }),
                ),
              ),
            );

            return React.createElement(
              ManagerFrame,
              {
                standaloneMode: true,
                standaloneApplication: standaloneRailOnly(snapshot, route),
                navPosition,
                workspaceMode: false,
                open: true,
                surface: 'modal',
                locale: 'zh-CN',
                sidebar: React.createElement(StandaloneNavigation, { snapshot, router }),
                header,
              },
              React.createElement(
                'div',
                { className: 'cxr-content', style: { padding: '20px 16px' } },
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
                  React.createElement('div', { style: { fontWeight: 600, marginBottom: '6px' } }, 'App Rail Alignment Fixture'),
                  React.createElement('div', { style: { color: 'var(--cx-muted)', fontSize: '12.5px' } },
                    'Verifies 32px x 32px rounded-8px controls, 16px icons, borderless utilities, and flush 2px active indicators.'
                  ),
                ),
              ),
            );
          }

          // Mock /api/auth/me cleanly so AccountMenu stays in local loopback state with zero network errors.
          const origFetch = window.fetch.bind(window);
          window.fetch = async (url, init) => {
            if (String(url).startsWith('/api/auth/me')) {
              return new Response(JSON.stringify({
                principal: { mode: 'owner', canManageShares: true },
                isLoopback: true,
                activeAccount: null,
                accounts: [],
                enabledProviders: [],
                canLogout: false,
              }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            if (String(url).startsWith('/api/')) {
              return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            return origFetch(url, init);
          };

          const rootSeat = document.getElementById('seat');
          const themeProjection = new HostThemeProjection(document);
          themeProjection.attach(rootSeat);
          createRoot(rootSeat).render(React.createElement(DemoApp));
          globalThis.__mounted = true;
        `,
          resolveDir: process.cwd(),
          sourcefile: 'app-rail-unify-fixture.tsx',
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
      await setViewport(cdp, 1280, 720)
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` })
      await expect.poll(() => cdp!.evaluate('globalThis.__mounted === true')).toBe(true)
      await expect.poll(() =>
        cdp!.evaluate('document.querySelector("nav[aria-label=\\"应用\\"]")?.getAttribute("data-nav-position")')
      ).toBe('top')

      // Check top rail (dark & light)
      // Wait for preferences sync to settle
      await cdp.evaluate(
        `window.dispatchEvent(new StorageEvent('storage', { key: 'cordisx.manager.ui-preferences.v1' }))`,
      )
      const topMetrics = await readMetrics(cdp)
      expect(topMetrics.railRect.height).toBe(45)
      expect(topMetrics.railGap).toBe(4)
      expect(topMetrics.listGap).toBe(4)
      expect(topMetrics.utilGap).toBe(4)
      expect(topMetrics.railPadLeft).toBe(12)
      expect(topMetrics.railPadRight).toBe(12)
      expect(topMetrics.brandRect.width).toBe(32)
      expect(topMetrics.brandRect.height).toBe(32)
      expect(topMetrics.brandRadius).toBe(8)
      expect(topMetrics.brandMarkSize).toBe(18)
      expect(topMetrics.activeRect.width).toBe(32)
      expect(topMetrics.activeRect.height).toBe(32)
      expect(topMetrics.activeRadius).toBe(8)
      expect(topMetrics.activeIconSize).toBe(16)
      expect(topMetrics.accountBtnRect.width).toBe(32)
      expect(topMetrics.accountBtnRect.height).toBe(32)
      expect(topMetrics.accountBtnRadius).toBe(8)
      expect(topMetrics.accountFallbackBorder).toBe(0)
      expect(topMetrics.accountFallbackBg).toBe('rgba(0, 0, 0, 0)')
      expect(topMetrics.settingsBtnRect.width).toBe(32)
      expect(topMetrics.settingsBtnRect.height).toBe(32)
      expect(topMetrics.settingsBtnRadius).toBe(8)
      // Leftmost & rightmost buttons align pixel-for-pixel with .cxr-header below!
      expect(topMetrics.brandRect.left).toBe(topMetrics.headerLeadRect.left)
      expect(topMetrics.settingsBtnRect.right).toBe(topMetrics.headerTrailRect.right)
      // Flush 2px indicator right on the bottom border (railRect.bottom - 1px border).
      expect(topMetrics.activeIndicator.height).toBe(2)
      expect(topMetrics.activeIndicator.bottom).toBe(topMetrics.railRect.bottom - 1)
      expect(topMetrics.brandDivider.width).toBe(1)
      expect(topMetrics.brandDivider.height).toBe(16)
      await captureIfRequested(cdp, '01-top-dark')

      await cdp.evaluate('globalThis.__setTheme("light")')
      await expect.poll(() => cdp!.evaluate('document.getElementById("seat").getAttribute("data-cordisx-app-theme")'))
        .toBe('light')
      await captureIfRequested(cdp, '02-top-light')

      // Check bottom rail (dark & light)
      await cdp.evaluate('globalThis.__setNavPosition("bottom")')
      await cdp.evaluate(
        `window.dispatchEvent(new StorageEvent('storage', { key: 'cordisx.manager.ui-preferences.v1' }))`,
      )
      await cdp.evaluate('globalThis.__setTheme("dark")')
      await expect.poll(() => cdp!.evaluate('document.querySelector(".cxr-dialog")?.getAttribute("data-nav-position")'))
        .toBe('bottom')
      const bottomMetrics = await readMetrics(cdp)
      expect(bottomMetrics.railRect.height).toBe(45)
      expect(bottomMetrics.brandRect.left).toBe(bottomMetrics.headerLeadRect.left)
      expect(bottomMetrics.settingsBtnRect.right).toBe(bottomMetrics.headerTrailRect.right)
      expect(bottomMetrics.activeIndicator.height).toBe(2)
      expect(bottomMetrics.activeIndicator.top).toBe(bottomMetrics.railRect.top + 1)
      expect(bottomMetrics.brandDivider.width).toBe(1)
      expect(bottomMetrics.brandDivider.height).toBe(16)
      await captureIfRequested(cdp, '03-bottom-dark')

      await cdp.evaluate('globalThis.__setTheme("light")')
      await expect.poll(() => cdp!.evaluate('document.getElementById("seat").getAttribute("data-cordisx-app-theme")'))
        .toBe('light')
      await captureIfRequested(cdp, '04-bottom-light')

      // Check left rail (dark & light)
      await cdp.evaluate('globalThis.__setNavPosition("left")')
      await cdp.evaluate(
        `window.dispatchEvent(new StorageEvent('storage', { key: 'cordisx.manager.ui-preferences.v1' }))`,
      )
      await cdp.evaluate('globalThis.__setTheme("dark")')
      await expect.poll(() => cdp!.evaluate('document.querySelector(".cxr-dialog")?.getAttribute("data-nav-position")'))
        .toBe('left')
      const leftMetrics = await readMetrics(cdp)
      expect(leftMetrics.railRect.width).toBe(64)
      expect(leftMetrics.activeRect.width).toBe(32)
      expect(leftMetrics.activeRect.height).toBe(32)
      expect(leftMetrics.activeRadius).toBe(8)
      expect(leftMetrics.activeIndicator.width).toBe(2)
      expect(Math.abs(leftMetrics.activeIndicator.left - leftMetrics.railRect.left)).toBeLessThanOrEqual(0.5)
      expect(leftMetrics.accountFallbackBorder).toBe(0)
      // Horizontal brand divider sits pixel-for-pixel flush with main > header's 1px bottom border.
      expect(leftMetrics.brandDivider.width).toBe(20)
      expect(leftMetrics.brandDivider.height).toBe(1)
      expect(leftMetrics.brandDivider.bottom).toBe(leftMetrics.headerRect.bottom)
      expect(leftMetrics.brandDivider.top).toBe(leftMetrics.headerRect.bottom - 1)
      expect(leftMetrics.listRect.top).toBe(leftMetrics.brandDivider.bottom + leftMetrics.railGap)
      await captureIfRequested(cdp, '05-left-dark')

      await cdp.evaluate('globalThis.__setTheme("light")')
      await expect.poll(() => cdp!.evaluate('document.getElementById("seat").getAttribute("data-cordisx-app-theme")'))
        .toBe('light')
      await captureIfRequested(cdp, '06-left-light')

      // Check narrow mobile viewport (430x844 dark & light)
      await setViewport(cdp, 430, 844)
      await cdp.evaluate('globalThis.__setTheme("dark")')
      await expect.poll(() => cdp!.evaluate('window.innerWidth')).toBe(430)
      await expect.poll(() =>
        cdp!.evaluate('document.querySelector("nav[aria-label=\\"应用\\"]")?.getAttribute("data-rail-orientation")')
      ).toBe('horizontal')
      const mobileMetrics = await readMetrics(cdp)
      expect(mobileMetrics.railRect.height).toBe(49)
      expect(mobileMetrics.brandRect.width).toBe(32)
      expect(mobileMetrics.activeRect.width).toBe(32)
      expect(mobileMetrics.activeRadius).toBe(8)
      expect(mobileMetrics.accountFallbackBorder).toBe(0)
      expect(mobileMetrics.activeIndicator.height).toBe(2)
      expect(mobileMetrics.activeIndicator.top).toBe(mobileMetrics.railRect.top + 1)
      expect(mobileMetrics.brandDivider.width).toBe(1)
      expect(mobileMetrics.brandDivider.height).toBe(16)
      await captureIfRequested(cdp, '07-mobile-dark')

      await cdp.evaluate('globalThis.__setTheme("light")')
      await expect.poll(() => cdp!.evaluate('document.getElementById("seat").getAttribute("data-cordisx-app-theme")'))
        .toBe('light')
      await captureIfRequested(cdp, '08-mobile-light')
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
