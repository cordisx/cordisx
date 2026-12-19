import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { createBrowserCdpPaneProvider } from '../packages/plugin-browser-cdp/src/ui/conversation-pane-register.js'
import { createDesktopCuaPaneProvider } from '../packages/plugin-desktop-cua/src/ui/conversation-pane-register.js'
import { createMobileAdbPaneProvider } from '../packages/plugin-mobile-adb/src/ui/conversation-pane-register.js'

const REPO_ROOT = path.resolve(import.meta.dirname, '..')

const PANE_CSS_FILES = [
  'packages/plugin-browser-cdp/src/ui/browser-cdp.css',
  'packages/plugin-browser-cdp/src/ui/browser-cdp-settings.css',
  'packages/plugin-desktop-cua/src/ui/desktop-cua.css',
  'packages/plugin-mobile-adb/src/ui/mobile-adb.css',
  'packages/plugin-browser-cdp/src/ui/browser-cdp-sidebar.css',
  'packages/plugin-browser-cdp/src/ui/browser-cdp-stream-popover.css',
  'packages/plugin-browser-cdp/src/ui/browser-cdp-review-popover.css',
  'packages/plugin-desktop-cua/src/ui/desktop-cua-review-popover.css',
  'packages/plugin-mobile-adb/src/ui/mobile-adb-review-popover.css',
  'packages/plugin-browser-cdp/src/ui/browser-cdp-address-banner.css',
] as const

/** Exact real CordisX Host dark theme tokens projected by the Web Manager (NO `--cx-bg`, NO `[data-theme="dark"]`). */
const REAL_HOST_DARK_TOKENS: Record<string, string> = {
  '--cx-surface': '#111318',
  '--cx-surface-raised': '#1a1d24',
  '--cx-hover': 'rgba(255, 255, 255, 0.08)',
  '--cx-border': 'rgba(255, 255, 255, 0.12)',
  '--cx-text': '#f3f4f6',
  '--cx-muted': '#9ca3af',
  '--cx-primary': '#f3f4f6',
  '--cx-primary-text': '#111318',
  '--cx-shadow': 'rgba(0, 0, 0, 0.55)',
}

const REAL_HOST_LIGHT_TOKENS: Record<string, string> = {
  '--cx-surface': '#ffffff',
  '--cx-surface-raised': '#f7f8fa',
  '--cx-hover': 'rgba(24, 33, 47, 0.06)',
  '--cx-border': 'rgba(24, 33, 47, 0.14)',
  '--cx-text': '#18212f',
  '--cx-muted': '#526071',
  '--cx-primary': '#1f2329',
  '--cx-primary-text': '#ffffff',
  '--cx-shadow': 'rgba(15, 23, 42, 0.18)',
}

/** Non-existent Host token names that previously caused white `#ffffff` toolbars in Dark Mode (#1674). */
const FORBIDDEN_NONEXISTENT_HOST_TOKENS = [
  '--cx-bg',
  '--cx-surface-elevated',
  '--cx-surface-hover',
  '--cx-text-muted',
  '--cx-accent',
  '--cx-accent-fg',
  '--cx-border-strong',
] as const

function extractRuleBlock(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const re = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`, 'u')
  const match = re.exec(css)
  if (!match) throw new Error(`Selector "${selector}" not found in stylesheet`)
  return match[1]!
}

function parseDeclarations(block: string): Record<string, string> {
  const decls: Record<string, string> = {}
  for (const part of block.replace(/\/\*[\s\S]*?\*\//gu, '').split(';')) {
    const idx = part.indexOf(':')
    if (idx < 0) continue
    const prop = part.slice(0, idx).trim()
    const val = part.slice(idx + 1).trim()
    if (prop && val) decls[prop] = val
  }
  return decls
}

function splitTopLevelVarArgs(inner: string): [string, string | undefined] {
  let depth = 0
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]
    if (ch === '(') depth += 1
    else if (ch === ')') depth -= 1
    else if (ch === ',' && depth === 0) {
      return [inner.slice(0, i).trim(), inner.slice(i + 1).trim()]
    }
  }
  return [inner.trim(), undefined]
}

function resolveCssValue(raw: string, vars: Record<string, string>, depth = 0): string {
  if (depth > 12) return raw
  let out = raw.trim()
  while (out.startsWith('var(') && out.endsWith(')')) {
    const inner = out.slice(4, -1)
    const [name, fallback] = splitTopLevelVarArgs(inner)
    const found = vars[name]
    if (found !== undefined) {
      out = resolveCssValue(found, vars, depth + 1)
    } else if (fallback !== undefined) {
      out = resolveCssValue(fallback, vars, depth + 1)
    } else {
      break
    }
  }
  return out
}

function relativeLuminance(hexColor: string): number {
  const match = /^#([0-9a-f]{6})$/iu.exec(hexColor.trim())
  if (!match) throw new Error(`Expected resolved #rrggbb color, got "${hexColor}"`)
  const n = parseInt(match[1]!, 16)
  const channels = [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff].map(c => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!
}

describe('Pane plugins dark-mode inheritance & per-pane canDetachHide (#1674 + #1680)', () => {
  it('uses zero non-existent Host tokens, does not clobber Host TDesign tokens, and never nests un-attributed cxh-tdesign-root', () => {
    for (const relPath of PANE_CSS_FILES) {
      const css = readFileSync(path.join(REPO_ROOT, relPath), 'utf8')
      for (const badToken of FORBIDDEN_NONEXISTENT_HOST_TOKENS) {
        expect(css, `${relPath} must not reference non-existent Host token ${badToken}`).not.toContain(badToken)
      }
      expect(css, `${relPath} must not clobber Host --td-bg-color-container`).not.toContain('--td-bg-color-container')
      expect(css, `${relPath} must not clobber Host --td-text-color-primary`).not.toContain('--td-text-color-primary')
    }
    for (
      const relTsx of [
        'packages/plugin-browser-cdp/src/ui/BrowserProfilesPage.tsx',
        'packages/plugin-browser-cdp/src/ui/BrowserProfileDetailPage.tsx',
      ]
    ) {
      const src = readFileSync(path.join(REPO_ROOT, relTsx), 'utf8')
      expect(src, `${relTsx} must not nest cxh-tdesign-root`).not.toContain('cxh-tdesign-root')
      expect(src, `${relTsx} must use cordisx/ui instead of raw tdesign-react`).not.toContain('tdesign-react')
    }
  })

  it('resolves dark backgrounds (luminance < 0.25) AND crisp light contrast across Browser, Manage/Settings, History, Desktop, and Mobile panes', () => {
    const browserCss = readFileSync(path.join(REPO_ROOT, PANE_CSS_FILES[0]), 'utf8')
    const browserSettingsCss = readFileSync(path.join(REPO_ROOT, PANE_CSS_FILES[1]), 'utf8')
    const desktopCss = readFileSync(path.join(REPO_ROOT, PANE_CSS_FILES[2]), 'utf8')
    const mobileCss = readFileSync(path.join(REPO_ROOT, PANE_CSS_FILES[3]), 'utf8')
    const browserReviewCss = readFileSync(path.join(REPO_ROOT, PANE_CSS_FILES[6]), 'utf8')
    const desktopReviewCss = readFileSync(path.join(REPO_ROOT, PANE_CSS_FILES[7]), 'utf8')
    const mobileReviewCss = readFileSync(path.join(REPO_ROOT, PANE_CSS_FILES[8]), 'utf8')

    const browserDarkVars = {
      ...REAL_HOST_DARK_TOKENS,
      ...parseDeclarations(extractRuleBlock(browserCss, '.cxb-root')),
    }
    const browserLightVars = {
      ...REAL_HOST_LIGHT_TOKENS,
      ...parseDeclarations(extractRuleBlock(browserCss, '.cxb-root')),
    }
    const desktopDarkVars = {
      ...REAL_HOST_DARK_TOKENS,
      ...parseDeclarations(extractRuleBlock(desktopCss, '.cxc-root')),
    }
    const mobileDarkVars = { ...REAL_HOST_DARK_TOKENS, ...parseDeclarations(extractRuleBlock(mobileCss, '.cxm-root')) }

    const darkTargets: Array<{
      readonly label: string
      readonly css: string
      readonly selector: string
      readonly vars: Record<string, string>
    }> = [
      { label: 'Browser .cxb-pane', css: browserCss, selector: '.cxb-pane', vars: browserDarkVars },
      { label: 'Browser .cxb-toolbar', css: browserCss, selector: '.cxb-toolbar', vars: browserDarkVars },
      { label: 'Browser .cxb-manage-pane', css: browserCss, selector: '.cxb-manage-pane', vars: browserDarkVars },
      { label: 'Browser .cxb-browser-menu', css: browserCss, selector: '.cxb-browser-menu', vars: browserDarkVars },
      { label: 'Browser .cxb-submenu-panel', css: browserCss, selector: '.cxb-submenu-panel', vars: browserDarkVars },
      { label: 'Browser .cxb-list', css: browserSettingsCss, selector: '.cxb-list', vars: browserDarkVars },
      { label: 'Browser .cxb-row-icon', css: browserSettingsCss, selector: '.cxb-row-icon', vars: browserDarkVars },
      { label: 'Browser .cxb-form-card', css: browserSettingsCss, selector: '.cxb-form-card', vars: browserDarkVars },
      {
        label: 'Browser .cxb-layered-scope-switch',
        css: browserSettingsCss,
        selector: '.cxb-layered-scope-switch',
        vars: browserDarkVars,
      },
      {
        label: 'Browser .cxb-newtab-search-bar',
        css: browserSettingsCss,
        selector: '.cxb-newtab-search-bar',
        vars: browserDarkVars,
      },
      {
        label: 'Browser .cxb-newtab-card',
        css: browserSettingsCss,
        selector: '.cxb-newtab-card',
        vars: browserDarkVars,
      },
      { label: 'Browser .cxb-highlight-tag', css: browserCss, selector: '.cxb-highlight-tag', vars: browserDarkVars },
      { label: 'Browser .cxb-popover', css: browserCss, selector: '.cxb-popover', vars: browserDarkVars },
      { label: 'Desktop .cxc-pane', css: desktopCss, selector: '.cxc-pane', vars: desktopDarkVars },
      { label: 'Desktop .cxc-toolbar', css: desktopCss, selector: '.cxc-toolbar', vars: desktopDarkVars },
      { label: 'Desktop .cxc-browser-menu', css: desktopCss, selector: '.cxc-browser-menu', vars: desktopDarkVars },
      { label: 'Desktop .cxc-highlight-tag', css: desktopCss, selector: '.cxc-highlight-tag', vars: desktopDarkVars },
      { label: 'Desktop .cxc-popover', css: desktopCss, selector: '.cxc-popover', vars: desktopDarkVars },
      { label: 'Mobile .cxm-pane', css: mobileCss, selector: '.cxm-pane', vars: mobileDarkVars },
      { label: 'Mobile .cxm-toolbar', css: mobileCss, selector: '.cxm-toolbar', vars: mobileDarkVars },
      { label: 'Mobile .cxm-browser-menu', css: mobileCss, selector: '.cxm-browser-menu', vars: mobileDarkVars },
      { label: 'Mobile .cxm-highlight-tag', css: mobileCss, selector: '.cxm-highlight-tag', vars: mobileDarkVars },
      { label: 'Mobile .cxm-popover', css: mobileCss, selector: '.cxm-popover', vars: mobileDarkVars },
      {
        label: 'Browser .cxb-review-popover',
        css: browserReviewCss,
        selector: '.cxb-review-popover',
        vars: browserDarkVars,
      },
      {
        label: 'Desktop .cxc-review-popover',
        css: desktopReviewCss,
        selector: '.cxc-review-popover',
        vars: desktopDarkVars,
      },
      {
        label: 'Mobile .cxm-review-popover',
        css: mobileReviewCss,
        selector: '.cxm-review-popover',
        vars: mobileDarkVars,
      },
    ]

    for (const target of darkTargets) {
      const decls = parseDeclarations(extractRuleBlock(target.css, target.selector))
      const rawBg = decls.background ?? decls['background-color']
      expect(rawBg, `${target.label} must declare background`).toBeTruthy()
      const resolved = resolveCssValue(rawBg!, target.vars)
      const lum = relativeLuminance(resolved)
      expect(lum, `${target.label} resolved "${resolved}" (luminance=${lum.toFixed(3)}) must be dark (< 0.25)`)
        .toBeLessThan(0.25)
    }

    const managePaneDecls = parseDeclarations(extractRuleBlock(browserCss, '.cxb-manage-pane'))
    const settingsPageDecls = parseDeclarations(extractRuleBlock(browserSettingsCss, '.cxb-settings-page'))
    expect(relativeLuminance(resolveCssValue(managePaneDecls.background!, browserLightVars))).toBeGreaterThan(0.75)
    expect(relativeLuminance(resolveCssValue(settingsPageDecls.color!, browserLightVars))).toBeLessThan(0.15)
    expect(browserCss).not.toContain('.cxb-settings-toggle-card')
  })

  it('includes all CordisX Host dark-mode attribute selectors in fallback rules across all 3 plugins', () => {
    for (const relPath of [PANE_CSS_FILES[0], PANE_CSS_FILES[2], PANE_CSS_FILES[3]]) {
      const css = readFileSync(path.join(REPO_ROOT, relPath), 'utf8')
      for (
        const attr of [
          '[data-theme="dark"]',
          '[data-cordisx-app-theme="dark"]',
          '[data-color-scheme="dark"]',
          '[data-color-theme="dark"]',
          '[theme-mode="dark"]',
          '.cx-dark',
          ':root.dark',
        ]
      ) {
        expect(css, `${relPath} should support dark fallback selector ${attr}`).toContain(attr)
      }
    }
  })

  it('exposes per-pane dynamic canDetachHide across Browser, Desktop CUA, and Mobile ADB (ONLY live streams/windows/devices)', () => {
    const browserProvider = createBrowserCdpPaneProvider()
    const desktopProvider = createDesktopCuaPaneProvider()
    const mobileProvider = createMobileAdbPaneProvider()

    expect(
      browserProvider.canDetachHide?.({
        paneId: 'b1',
        type: 'browser-cdp',
        title: '管理',
        params: { view: 'manage' },
        scope: 'conversation',
      }),
    ).toBe(false)
    expect(
      browserProvider.canDetachHide?.({
        paneId: 'b2',
        type: 'browser-cdp',
        title: '历史',
        params: { view: 'history' },
        scope: 'conversation',
      }),
    ).toBe(false)
    expect(
      browserProvider.canDetachHide?.({
        paneId: 'b3',
        type: 'browser-cdp',
        title: '新标签页',
        params: {},
        scope: 'conversation',
      }),
    ).toBe(false)
    expect(
      browserProvider.canDetachHide?.({
        paneId: 'b4',
        type: 'browser-cdp',
        title: 'GitHub',
        params: { sessionId: 's1', targetId: 't1' },
        scope: 'conversation',
      }),
    ).toBe(true)

    expect(
      desktopProvider.canDetachHide?.({
        paneId: 'd1',
        type: 'desktop-cua',
        title: '桌面应用',
        params: {},
        scope: 'conversation',
      }),
    ).toBe(false)
    expect(
      desktopProvider.canDetachHide?.({
        paneId: 'd2',
        type: 'desktop-cua',
        title: '设置',
        params: { view: 'settings', windowId: 12 },
        scope: 'conversation',
      }),
    ).toBe(false)
    expect(
      desktopProvider.canDetachHide?.({
        paneId: 'd3',
        type: 'desktop-cua',
        title: 'Feishu',
        params: { windowId: 10725 },
        scope: 'conversation',
      }),
    ).toBe(true)

    expect(
      mobileProvider.canDetachHide?.({
        paneId: 'm1',
        type: 'mobile-adb',
        title: '安卓手机',
        params: {},
        scope: 'conversation',
      }),
    ).toBe(false)
    expect(
      mobileProvider.canDetachHide?.({
        paneId: 'm2',
        type: 'mobile-adb',
        title: '设置',
        params: { view: 'settings', serial: 'R5CT' },
        scope: 'conversation',
      }),
    ).toBe(false)
    expect(
      mobileProvider.canDetachHide?.({
        paneId: 'm3',
        type: 'mobile-adb',
        title: 'Pixel 9',
        params: { serial: 'R5CT123' },
        scope: 'conversation',
      }),
    ).toBe(true)
  })

  it('aligns all pane toolbars to the shared 16px leading icon axis (9px start + --cx-column-inset end) and enforces single-layer Popover menu padding', () => {
    const browserCss = readFileSync(path.join(REPO_ROOT, PANE_CSS_FILES[0]), 'utf8')
    const desktopCss = readFileSync(path.join(REPO_ROOT, PANE_CSS_FILES[2]), 'utf8')
    const mobileCss = readFileSync(path.join(REPO_ROOT, PANE_CSS_FILES[3]), 'utf8')

    for (
      const [css, selector] of [
        [browserCss, '.cxb-toolbar'],
        [desktopCss, '.cxc-toolbar'],
        [mobileCss, '.cxm-toolbar'],
      ] as const
    ) {
      const decls = parseDeclarations(extractRuleBlock(css, selector))
      expect(decls['padding-block']).toBe('0')
      expect(decls['padding-inline-start']).toBe('9px')
      expect(decls['padding-inline-end']).toBe('var(--cx-column-inset, 12px)')
    }

    expect(parseDeclarations(extractRuleBlock(browserCss, '.cxb-toolbar-cluster')).gap).toBe('4px')
    expect(parseDeclarations(extractRuleBlock(desktopCss, '.cxc-toolbar-cluster')).gap).toBe('4px')
    expect(parseDeclarations(extractRuleBlock(mobileCss, '.cxm-toolbar-cluster')).gap).toBe('4px')

    expect(parseDeclarations(extractRuleBlock(browserCss, '.cxb-browser-menu')).padding).toBe('4px')
    expect(parseDeclarations(extractRuleBlock(browserCss, '.cxb-submenu-panel')).padding).toBe('4px')
    expect(parseDeclarations(extractRuleBlock(desktopCss, '.cxc-browser-menu')).padding).toBe('4px')
    expect(parseDeclarations(extractRuleBlock(desktopCss, '.cxc-submenu-panel')).padding).toBe('4px')
    expect(parseDeclarations(extractRuleBlock(mobileCss, '.cxm-browser-menu')).padding).toBe('4px')
    expect(parseDeclarations(extractRuleBlock(mobileCss, '.cxm-submenu-panel')).padding).toBe('4px')

    const browserToolbar = readFileSync(
      path.join(REPO_ROOT, 'packages/plugin-browser-cdp/src/ui/BrowserCdpToolbar.tsx'),
      'utf8',
    )
    const desktopToolbar = readFileSync(
      path.join(REPO_ROOT, 'packages/plugin-desktop-cua/src/ui/DesktopCuaToolbar.tsx'),
      'utf8',
    )
    const mobileToolbar = readFileSync(
      path.join(REPO_ROOT, 'packages/plugin-mobile-adb/src/ui/MobileAdbToolbar.tsx'),
      'utf8',
    )

    expect(browserToolbar.match(/style=\{\{ padding: 0, overflow: 'visible' \}\}/gu)?.length).toBe(3)
    expect(desktopToolbar.match(/style=\{\{ padding: 0, overflow: 'visible' \}\}/gu)?.length).toBe(2)
    expect(mobileToolbar.match(/style=\{\{ padding: 0, overflow: 'visible' \}\}/gu)?.length).toBe(2)

    // Uniform 30px height and shared border-radius across every control in all three pane toolbars
    const browserToolbarDecls = parseDeclarations(extractRuleBlock(browserCss, '.cxb-toolbar'))
    const desktopToolbarDecls = parseDeclarations(extractRuleBlock(desktopCss, '.cxc-toolbar'))
    const mobileToolbarDecls = parseDeclarations(extractRuleBlock(mobileCss, '.cxm-toolbar'))
    expect(browserToolbarDecls['--cxb-toolbar-control-h']).toBe('30px')
    expect(browserToolbarDecls['--cxb-toolbar-control-radius']).toBe('var(--cx-control-radius, 8px)')
    expect(desktopToolbarDecls['--cxc-toolbar-control-h']).toBe('30px')
    expect(desktopToolbarDecls['--cxc-toolbar-control-radius']).toBe('var(--cx-control-radius, 8px)')
    expect(mobileToolbarDecls['--cxm-toolbar-control-h']).toBe('30px')
    expect(mobileToolbarDecls['--cxm-toolbar-control-radius']).toBe('var(--cx-control-radius, 8px)')

    for (
      const [css, iconSel, fieldSel, hVar, rVar] of [
        [
          browserCss,
          '.cxb-toolbar .cxr-ui-icon-button[data-size]',
          '.cxb-toolbar .cxr-ui-input.cxb-url-input',
          'var(--cxb-toolbar-control-h)',
          'var(--cxb-toolbar-control-radius)',
        ],
        [
          desktopCss,
          '.cxc-toolbar .cxr-ui-icon-button[data-size]',
          '.cxc-toolbar .cxr-ui-select.cxc-window-select .cxr-ui-select-trigger',
          'var(--cxc-toolbar-control-h)',
          'var(--cxc-toolbar-control-radius)',
        ],
        [
          mobileCss,
          '.cxm-toolbar .cxr-ui-icon-button[data-size]',
          '.cxm-toolbar .cxr-ui-select.cxm-device-select .cxr-ui-select-trigger',
          'var(--cxm-toolbar-control-h)',
          'var(--cxm-toolbar-control-radius)',
        ],
      ] as const
    ) {
      const iconDecls = parseDeclarations(extractRuleBlock(css, iconSel))
      expect(iconDecls.width).toBe(hVar)
      expect(iconDecls['min-width']).toBe(hVar)
      expect(iconDecls.height).toBe(hVar)
      expect(iconDecls['min-height']).toBe(hVar)
      expect(iconDecls['box-sizing']).toBe('border-box')
      expect(iconDecls['border-radius']).toBe(rVar)

      const fieldDecls = parseDeclarations(extractRuleBlock(css, fieldSel))
      expect(fieldDecls.height).toBe(hVar)
      expect(fieldDecls['min-height']).toBe(hVar)
      expect(fieldDecls['box-sizing']).toBe('border-box')
      expect(fieldDecls['border-radius']).toBe(rVar)
    }

    const streamPillDecls = parseDeclarations(extractRuleBlock(browserCss, '.cxb-stream-pill'))
    expect(streamPillDecls.height).toBe('var(--cxb-toolbar-control-h, 30px)')
    expect(streamPillDecls['min-height']).toBe('var(--cxb-toolbar-control-h, 30px)')
    expect(streamPillDecls['box-sizing']).toBe('border-box')
    expect(streamPillDecls['border-radius']).toBe('var(--cxb-toolbar-control-radius, 8px)')
  })
})
