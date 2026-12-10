import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'
import { resolveSidebarNavigationParent } from '../packages/cli/src/renderer/adapter/dom.js'
import { projectSidebarAppearance } from '../packages/cli/src/renderer/adapter/sidebar-appearance.js'
import { createSidebarItem } from '../packages/cli/src/renderer/host-ui/SidebarItem.js'

const hostSidebarCss = readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../packages/cli/assets/host-sidebar.css'),
  'utf8',
)

function fixture(markup: string): JSDOM {
  const dom = new JSDOM(markup)
  Object.defineProperty(dom.window.HTMLElement.prototype, 'getClientRects', { value: () => ({ length: 1 }) })
  return dom
}

describe('native sidebar navigation seat', () => {
  it('finds the 26.924 action stack beside the section-only scroll region', () => {
    const dom = fixture(`<aside>
      <nav role="navigation">
        <div style="display:flex;flex-direction:column">
          <div style="display:flex"><button>Mode</button><button>Search</button></div>
          <div id="actions" style="display:flex;flex-direction:column"><button>New</button><button>Explore</button></div>
        </div>
        <div data-app-action-sidebar-scroll>
          <section data-app-action-sidebar-section><button>Recents</button></section>
          <section data-app-action-sidebar-section><button>Projects</button></section>
        </div>
      </nav>
    </aside>`)
    const document = dom.window.document
    const sidebar = document.querySelector<HTMLElement>('[data-app-action-sidebar-scroll]')!
    const actions = document.querySelector<HTMLElement>('#actions')!
    expect(resolveSidebarNavigationParent(document, sidebar)).toBe(actions)
    const nativeButtons = [...actions.querySelectorAll('button')]
    const pluginRoot = document.createElement('div')
    pluginRoot.dataset.cordisxSurfaceHost = 'sidebar.navigation'
    actions.append(pluginRoot)
    expect(resolveSidebarNavigationParent(document, sidebar)).toBe(actions)
    expect([...actions.querySelectorAll('button')]).toEqual(nativeButtons)
    expect(sidebar.querySelector('[data-cordisx-surface-host]')).toBeNull()
    dom.window.close()
  })

  it('fails closed when the native header has more than one vertical action stack', () => {
    const dom = fixture(`<nav role="navigation">
      <div><div style="display:flex;flex-direction:column"><button>First</button></div>
        <div style="display:grid;flex-direction:column"><button>Second</button></div></div>
      <div data-app-action-sidebar-scroll><section data-app-action-sidebar-section><button>Recents</button></section></div>
    </nav>`)
    const document = dom.window.document
    expect(resolveSidebarNavigationParent(
      document,
      document.querySelector<HTMLElement>(
        '[data-app-action-sidebar-scroll]',
      )!,
    )).toBeUndefined()
    dom.window.close()
  })

  it('keeps the existing action stack inside a legacy scroll region', () => {
    const dom = fixture(`<aside><div data-app-action-sidebar-scroll>
      <div id="actions" style="display:flex;flex-direction:column"><button>New</button><button>Explore</button></div>
      <section data-app-action-sidebar-section><button>Recents</button></section>
    </div></aside>`)
    const document = dom.window.document
    expect(resolveSidebarNavigationParent(
      document,
      document.querySelector<HTMLElement>(
        '[data-app-action-sidebar-scroll]',
      )!,
    )).toBe(document.querySelector('#actions'))
    dom.window.close()
  })

  it('keeps the primary navigation button flush with native wide-sidebar rows while preserving trailing-action gutters', () => {
    const dom = fixture(`<aside>
      <nav role="navigation">
        <div style="display:flex;flex-direction:column">
          <div style="display:flex"><button>Mode</button></div>
          <div id="actions" style="display:flex;flex-direction:column">
            <button id="native-new" style="padding-left:8px;padding-right:8px;padding-inline-start:8px;column-gap:8px;border-radius:10px;font-size:13px;line-height:18.5714px">New chat</button>
          </div>
        </div>
        <div data-app-action-sidebar-scroll>
          <section data-app-action-sidebar-section><button>Recents</button></section>
        </div>
      </nav>
    </aside>`)
    const document = dom.window.document
    const style = document.createElement('style')
    style.textContent = hostSidebarCss
    document.head.append(style)

    const actions = document.querySelector<HTMLElement>('#actions')!
    const nativeButton = document.querySelector<HTMLButtonElement>('#native-new')!
    nativeButton.getBoundingClientRect = () => ({
      x: 8,
      y: 100,
      left: 8,
      top: 100,
      right: 282,
      bottom: 130,
      width: 274,
      height: 30,
      toJSON() {},
    })

    const root = document.createElement('div')
    root.className = 'cordisx-native-seat cordisx-sidebar-navigation'
    root.dataset.cordisxSurfaceHost = 'sidebar.navigation'
    actions.append(root)
    projectSidebarAppearance(root, { hostId: 'com.openai.codex', mode: 'codex' }, nativeButton)

    const navigation = document.createElement('div')
    navigation.className = 'cordisx-navigation'
    const plainItem = createSidebarItem(document, { id: 'conversations:home', label: '对话' })
    const itemWithAction = createSidebarItem(document, { id: 'conversations:pinned', label: '置顶' })
    const actionButton = document.createElement('button')
    actionButton.type = 'button'
    actionButton.className = 'cordisx-navigation-direct-action'
    itemWithAction.actions.append(actionButton)
    navigation.append(plainItem.element, itemWithAction.element)
    root.append(navigation)

    expect(root.style.getPropertyValue('--cordisx-nav-content-gutter')).toBe('8px')
    expect(root.style.getPropertyValue('--cordisx-nav-single-height')).toBe('30px')

    // Plain rows keep zero inline padding on .cxsi-row so .cxsi-primary spans the full row width (flush with native buttons).
    expect(hostSidebarCss).toMatch(
      /\.cxsi-row\.cordisx-nav-row\[data-sidebar-item\]\s*\{[^}]*padding-inline:\s*0;/u,
    )
    expect(hostSidebarCss).toMatch(
      /\.cxsi-row\.cordisx-nav-row\[data-sidebar-item\]\s*>\s*\.cxsi-primary\.cordisx-nav-primary\s*\{[^}]*box-sizing:\s*border-box;[^}]*padding-inline:\s*var\(--cordisx-nav-content-gutter,\s*8px\);/u,
    )
    const primaryStyle = dom.window.getComputedStyle(plainItem.primary)
    expect(primaryStyle.boxSizing).toBe('border-box')

    // Rows with visible trailing actions clear primary's trailing padding and apply the outer gutter on .cordisx-nav-actions.
    expect(itemWithAction.element.matches(':has(> .cordisx-nav-actions > *)')).toBe(true)
    expect(plainItem.element.matches(':has(> .cordisx-nav-actions > *)')).toBe(false)
    expect(itemWithAction.actions.hasAttribute('hidden')).toBe(false)
    expect(hostSidebarCss).toMatch(
      /\.cxsi-row\.cordisx-nav-row\[data-sidebar-item\]:has\(\s*> \.cordisx-nav-actions:not\(\[hidden\]\)\s+> \*\s*\)\s*> \.cxsi-primary\.cordisx-nav-primary\s*\{\s*padding-inline-end:\s*0;\s*\}/u,
    )
    expect(hostSidebarCss).toMatch(
      /\.cordisx-nav-actions\s*\{[^}]*padding-inline-end:\s*var\(--cordisx-nav-content-gutter,\s*8px\);/u,
    )
    dom.window.close()
  })
})
