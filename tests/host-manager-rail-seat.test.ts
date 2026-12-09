import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'
import { resolveManagerRailSeat } from '../packages/cli/src/renderer/host-probes.js'

function makeVisible(root: ParentNode): void {
  for (const element of root.querySelectorAll<HTMLElement>('nav,button')) {
    element.getClientRects = () => ({ length: 1 }) as DOMRectList
  }
}

function railDocument(options: {
  readonly includeQuota?: boolean
  readonly includeAvatar?: boolean
  readonly quotaVariant?: 'zh-ring' | 'en-description' | 'suspense-placeholder'
} = {}): Document {
  const includeQuota = options.includeQuota ?? true
  const includeAvatar = options.includeAvatar ?? true
  const quotaVariant = options.quotaVariant ?? 'zh-ring'
  const quotaMarkup = !includeQuota
    ? ''
    : quotaVariant === 'zh-ring'
    ? '<button type="button" aria-label="额度"><svg viewBox="0 0 28 28"><circle cx="14" cy="14" r="11"></circle></svg></button>'
    : quotaVariant === 'en-description'
    ? '<button type="button" aria-label="Usage" aria-description="5-hour usage: 18%"></button>'
    : '<button type="button" aria-hidden="true" disabled tabindex="-1"></button>'
  const avatarMarkup = includeAvatar
    ? '<div class="flex w-full"><button type="button" aria-label="账户"><img alt="User avatar" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" /></button></div>'
    : ''
  const footerMarkup = includeQuota || includeAvatar
    ? `<div class="relative shrink-0 w-9">
        <div class="flex items-center flex-col gap-2" data-testid="rail-footer-stack">
          <div class="flex items-center empty:hidden flex-col gap-2" data-testid="rail-usage-stack">${quotaMarkup}</div>
          ${avatarMarkup}
        </div>
      </div>`
    : ''

  const document = new JSDOM(`<!doctype html><body>
    <nav data-app-navigation-rail="true" aria-label="应用导航" class="flex flex-col items-center gap-2">
      <div aria-hidden="true"></div>
      <div class="flex flex-1 flex-col gap-2" data-testid="rail-top-destinations">
        <div class="flex shrink-0 items-center">
          <button type="button" data-sidebar-destination="builtin:home" aria-current="page">首页</button>
        </div>
        <div class="contents">
          <button type="button" data-sidebar-destination="builtin:automations">定时任务</button>
        </div>
        <button type="button" data-sidebar-destination="builtin:library">资料库</button>
      </div>
      ${footerMarkup}
    </nav>
  </body>`).window.document
  makeVisible(document)
  return document
}

describe('Bottom-left Manager rail seat above quota (额度)', () => {
  it.each(['zh-ring', 'en-description', 'suspense-placeholder'] as const)(
    'inserts in the bottom-left footer immediately above the quota button (%s), not below Home',
    quotaVariant => {
      const document = railDocument({ quotaVariant })
      const home = document.querySelector<HTMLButtonElement>('[data-sidebar-destination="builtin:home"]')!
      const topDestinations = document.querySelector<HTMLElement>('[data-testid="rail-top-destinations"]')!
      const usageStack = document.querySelector<HTMLElement>('[data-testid="rail-usage-stack"]')!
      const quotaButton = usageStack.querySelector<HTMLButtonElement>('button')!

      const seat = resolveManagerRailSeat(document)
      expect(seat).toBeDefined()
      expect(seat?.anchorKind).toBe('quota')
      expect(seat?.homeButton).toBe(home)
      expect(seat?.container).toBe(usageStack)
      expect(seat?.before).toBe(quotaButton)

      const managerItem = document.createElement('div')
      managerItem.dataset.cordisxManagerRailItem = 'true'
      seat!.container.insertBefore(managerItem, seat!.before)

      expect([...usageStack.children]).toEqual([managerItem, quotaButton])
      expect(topDestinations.contains(managerItem)).toBe(false)
      expect(resolveManagerRailSeat(document)).toEqual(seat)

      managerItem.remove()
      expect(resolveManagerRailSeat(document)).toEqual(seat)
    },
  )

  it('anchors above the user avatar footer button before quota renders, then migrates cleanly above quota', () => {
    const document = railDocument({ includeQuota: false, includeAvatar: true })
    const footerStack = document.querySelector<HTMLElement>('[data-testid="rail-footer-stack"]')!
    const usageStack = document.querySelector<HTMLElement>('[data-testid="rail-usage-stack"]')!
    const avatarButton = footerStack.querySelector<HTMLButtonElement>('button[aria-label="账户"]')!

    const initialSeat = resolveManagerRailSeat(document)
    expect(initialSeat?.anchorKind).toBe('footer')
    expect(initialSeat?.container).toBe(footerStack)
    expect(initialSeat?.before).toBe(avatarButton.parentElement)

    const managerItem = document.createElement('div')
    managerItem.dataset.cordisxManagerRailItem = 'true'
    initialSeat!.container.insertBefore(managerItem, initialSeat!.before)
    expect(managerItem.nextElementSibling).toBe(avatarButton.parentElement)

    // Simulate async AmbientUsageRailMenu mount for the 额度 ring
    usageStack.innerHTML = '<button type="button" aria-label="额度"><svg viewBox="0 0 28 28"></svg></button>'
    makeVisible(usageStack)
    const quotaButton = usageStack.querySelector<HTMLButtonElement>('button')!

    const upgradedSeat = resolveManagerRailSeat(document)
    expect(upgradedSeat?.anchorKind).toBe('quota')
    expect(upgradedSeat?.container).toBe(usageStack)
    expect(upgradedSeat?.before).toBe(quotaButton)

    upgradedSeat!.container.insertBefore(managerItem, upgradedSeat!.before)
    expect(document.querySelectorAll('[data-cordisx-manager-rail-item]')).toHaveLength(1)
    expect([...usageStack.children]).toEqual([managerItem, quotaButton])
  })

  it('falls back to the bottom tail of the navigation rail when no footer buttons exist yet', () => {
    const document = railDocument({ includeQuota: false, includeAvatar: false })
    const rail = document.querySelector<HTMLElement>('nav[data-app-navigation-rail="true"]')!
    const seat = resolveManagerRailSeat(document)
    expect(seat?.anchorKind).toBe('rail-tail')
    expect(seat?.container).toBe(rail)
    expect(seat?.before).toBeNull()
  })

  it('fails closed when the rail, Home button, or quota anchor is duplicated or hidden', () => {
    const document = railDocument()
    const rail = document.querySelector('nav')!
    rail.after(rail.cloneNode(true))
    expect(resolveManagerRailSeat(document)).toBeUndefined()
    rail.nextElementSibling?.remove()

    const home = document.querySelector<HTMLButtonElement>('[data-sidebar-destination="builtin:home"]')!
    const duplicateHome = home.cloneNode(true) as HTMLButtonElement
    duplicateHome.getClientRects = home.getClientRects
    rail.append(duplicateHome)
    expect(resolveManagerRailSeat(document)).toBeUndefined()
    duplicateHome.remove()

    home.getClientRects = () => ({ length: 0 }) as DOMRectList
    expect(resolveManagerRailSeat(document)).toBeUndefined()
    home.getClientRects = () => ({ length: 1 }) as DOMRectList

    const usageStack = document.querySelector<HTMLElement>('[data-testid="rail-usage-stack"]')!
    const quota = usageStack.querySelector<HTMLButtonElement>('button')!
    const duplicateQuota = quota.cloneNode(true) as HTMLButtonElement
    duplicateQuota.getClientRects = quota.getClientRects
    usageStack.append(duplicateQuota)
    expect(resolveManagerRailSeat(document)).toBeUndefined()
  })
})
