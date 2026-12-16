import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const REPO_ROOT = path.resolve(import.meta.dirname, '..')

const PANE_CSS_FILES = [
  'packages/plugin-browser-cdp/src/ui/browser-cdp.css',
  'packages/plugin-browser-cdp/src/ui/browser-cdp-settings.css',
  'packages/plugin-desktop-cua/src/ui/desktop-cua.css',
  'packages/plugin-mobile-adb/src/ui/mobile-adb.css',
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
  for (const part of block.split(';')) {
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

describe('Pane plugins dark-mode inheritance from real CordisX Host tokens (#1674)', () => {
  it('uses zero non-existent Host tokens and does not clobber Host TDesign surface/text tokens', () => {
    for (const relPath of PANE_CSS_FILES) {
      const css = readFileSync(path.join(REPO_ROOT, relPath), 'utf8')
      for (const badToken of FORBIDDEN_NONEXISTENT_HOST_TOKENS) {
        expect(css, `${relPath} must not reference non-existent Host token ${badToken}`).not.toContain(badToken)
      }
      expect(css, `${relPath} must not clobber Host --td-bg-color-container`).not.toContain('--td-bg-color-container')
      expect(css, `${relPath} must not clobber Host --td-text-color-primary`).not.toContain('--td-text-color-primary')
    }
  })

  it('resolves dark backgrounds (luminance < 0.25) across Browser, Desktop, and Mobile panes using ONLY real Host dark tokens without [data-theme="dark"]', () => {
    const browserCss = readFileSync(path.join(REPO_ROOT, PANE_CSS_FILES[0]), 'utf8')
    const browserSettingsCss = readFileSync(path.join(REPO_ROOT, PANE_CSS_FILES[1]), 'utf8')
    const desktopCss = readFileSync(path.join(REPO_ROOT, PANE_CSS_FILES[2]), 'utf8')
    const mobileCss = readFileSync(path.join(REPO_ROOT, PANE_CSS_FILES[3]), 'utf8')

    const browserVars = { ...REAL_HOST_DARK_TOKENS, ...parseDeclarations(extractRuleBlock(browserCss, '.cxb-root')) }
    const desktopVars = { ...REAL_HOST_DARK_TOKENS, ...parseDeclarations(extractRuleBlock(desktopCss, '.cxc-root')) }
    const mobileVars = { ...REAL_HOST_DARK_TOKENS, ...parseDeclarations(extractRuleBlock(mobileCss, '.cxm-root')) }

    const targets: Array<
      { readonly label: string; readonly css: string; readonly selector: string; readonly vars: Record<string, string> }
    > = [
      { label: 'Browser .cxb-pane', css: browserCss, selector: '.cxb-pane', vars: browserVars },
      { label: 'Browser .cxb-toolbar', css: browserCss, selector: '.cxb-toolbar', vars: browserVars },
      { label: 'Browser .cxb-browser-menu', css: browserCss, selector: '.cxb-browser-menu', vars: browserVars },
      { label: 'Browser .cxb-submenu-panel', css: browserCss, selector: '.cxb-submenu-panel', vars: browserVars },
      {
        label: 'Browser .cxb-newtab-search-bar',
        css: browserSettingsCss,
        selector: '.cxb-newtab-search-bar',
        vars: browserVars,
      },
      { label: 'Browser .cxb-newtab-card', css: browserSettingsCss, selector: '.cxb-newtab-card', vars: browserVars },
      { label: 'Desktop .cxc-pane', css: desktopCss, selector: '.cxc-pane', vars: desktopVars },
      { label: 'Desktop .cxc-toolbar', css: desktopCss, selector: '.cxc-toolbar', vars: desktopVars },
      { label: 'Desktop .cxc-browser-menu', css: desktopCss, selector: '.cxc-browser-menu', vars: desktopVars },
      { label: 'Mobile .cxm-pane', css: mobileCss, selector: '.cxm-pane', vars: mobileVars },
      { label: 'Mobile .cxm-toolbar', css: mobileCss, selector: '.cxm-toolbar', vars: mobileVars },
      { label: 'Mobile .cxm-browser-menu', css: mobileCss, selector: '.cxm-browser-menu', vars: mobileVars },
    ]

    for (const target of targets) {
      const decls = parseDeclarations(extractRuleBlock(target.css, target.selector))
      const rawBg = decls.background ?? decls['background-color']
      expect(rawBg, `${target.label} must declare background`).toBeTruthy()
      const resolved = resolveCssValue(rawBg!, target.vars)
      const lum = relativeLuminance(resolved)
      expect(lum, `${target.label} resolved "${resolved}" (luminance=${lum.toFixed(3)}) must be dark (< 0.25)`)
        .toBeLessThan(0.25)
    }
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
})
