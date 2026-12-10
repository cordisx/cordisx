import { JSDOM } from 'jsdom'
import { describe, expect, it, vi } from 'vitest'
import {
  currentNativeComposerThreadId,
  locateNativeModelProviderMountSeat,
  locateNativeModelProviderSeat,
  locateNativeModelSelectionControl,
  locateNativeQuestionModelTrigger,
  nativeModelProviderComposers,
} from '../packages/cli/src/renderer/adapter/native-model-provider-seat.js'
import { composer } from './fixtures/native-model-provider-composer.js'

describe('native model provider seat', () => {
  it('recognizes a unified model owner when the optional effort-controls flag is absent', async () => {
    const dom = new JSDOM('<!doctype html><body></body>')
    const { trigger, selectModel } = composer(dom.window.document)
    delete trigger.dataset.codexIntelligenceTrigger
    trigger.dataset.composerNavigationTarget = 'reasoning'
    trigger.dataset.selectedReasoningEffort = 'high'
    const fiber = (trigger as unknown as Record<string, unknown>)['__reactFiber$test'] as {
      return: { memoizedProps: Record<string, unknown> }
    }
    const props = fiber.return.memoizedProps
    delete props.showReasoningEffortControls
    delete props.onSelectReasoningEffort
    props.onSelectComplete = () => {}
    props.onBeforeSelectModel = () => true
    try {
      expect(locateNativeModelProviderSeat(dom.window.document)?.trigger).toBe(trigger)
      await locateNativeModelSelectionControl(trigger)!.selectModel('model-b', 'high')
      expect(selectModel).toHaveBeenCalledWith('model-b', 'high')
      props.showReasoningEffortControls = false
      expect(locateNativeModelProviderSeat(dom.window.document)).toBeUndefined()
      delete props.showReasoningEffortControls
      delete props.onBeforeSelectModel
      expect(locateNativeModelProviderSeat(dom.window.document)).toBeUndefined()
      props.onBeforeSelectModel = () => true
      const currentModel = props.model
      props.model = undefined
      expect(locateNativeModelProviderSeat(dom.window.document)).toBeUndefined()
      props.model = currentModel
      props.menuView = 'unrecognized'
      expect(locateNativeModelProviderSeat(dom.window.document)).toBeUndefined()
    } finally {
      dom.window.close()
    }
  })
  it('keeps unified model seats scoped to each composer and refuses duplicate candidates', () => {
    const dom = new JSDOM('<!doctype html><body></body>')
    const { trigger } = composer(dom.window.document)
    delete trigger.dataset.codexIntelligenceTrigger
    trigger.dataset.composerNavigationTarget = 'reasoning'
    trigger.dataset.selectedReasoningEffort = 'high'
    const owner = trigger.closest<HTMLElement>('[data-codex-composer-root]')!
    const footer = trigger.closest<HTMLElement>('[data-composer-footer-responsive]')!
    const fiber = (trigger as unknown as Record<string, unknown>)['__reactFiber$test'] as {
      return: { memoizedProps: Record<string, unknown> }
    }
    delete fiber.return.memoizedProps.showReasoningEffortControls
    delete fiber.return.memoizedProps.onSelectReasoningEffort
    fiber.return.memoizedProps.onSelectComplete = () => {}
    fiber.return.memoizedProps.onBeforeSelectModel = () => true
    const duplicate = trigger.cloneNode(true) as HTMLElement
    Object.defineProperty(duplicate, '__reactFiber$test', { value: fiber })
    duplicate.getBoundingClientRect = trigger.getBoundingClientRect
    try {
      trigger.after(duplicate)
      expect(locateNativeModelProviderMountSeat(dom.window.document, owner)).toBeUndefined()
      duplicate.remove()

      const other = owner.cloneNode(true) as HTMLElement
      const otherFooter = other.querySelector<HTMLElement>('[data-composer-footer-responsive]')!
      const otherTrigger = other.querySelector<HTMLElement>('[data-composer-navigation-target]')!
      Object.defineProperty(otherTrigger, '__reactFiber$test', { value: fiber })
      other.getBoundingClientRect = owner.getBoundingClientRect
      otherFooter.getBoundingClientRect = footer.getBoundingClientRect
      otherTrigger.getBoundingClientRect = trigger.getBoundingClientRect
      dom.window.document.body.append(other)
      expect(locateNativeModelProviderMountSeat(dom.window.document, owner)?.trigger).toBe(trigger)
      expect(locateNativeModelProviderMountSeat(dom.window.document, other)?.trigger).toBe(otherTrigger)
      expect(locateNativeModelProviderMountSeat(dom.window.document)).toBeUndefined()
      expect(nativeModelProviderComposers(dom.window.document)).toEqual([owner, other])
    } finally {
      dom.window.close()
    }
  })
  it('keeps the same thread identifiable when its question card collapses the model picker', () => {
    const dom = new JSDOM('<!doctype html><body></body>')
    const { trigger } = composer(dom.window.document, 'question-thread')
    const root = trigger.closest<HTMLElement>('[data-codex-composer-root]')!
    const hidden = trigger.parentElement!
    hidden.setAttribute('inert', '')
    hidden.setAttribute('aria-hidden', 'true')
    hidden.classList.add('invisible')
    hidden.style.visibility = 'hidden'
    const card = dom.window.document.createElement('div')
    card.setAttribute('data-codex-composer-request-navigation', 'true')
    card.innerHTML = '<div role="radiogroup"></div>'
    card.getBoundingClientRect = root.getBoundingClientRect
    root.prepend(card)
    expect(locateNativeModelProviderMountSeat(dom.window.document, root)).toBeUndefined()
    expect(locateNativeQuestionModelTrigger(dom.window.document, root)).toBe(trigger)
    expect(currentNativeComposerThreadId(dom.window.document, root)).toBe('question-thread')
    expect(nativeModelProviderComposers(dom.window.document)).toEqual([root])
    root.setAttribute('inert', '')
    expect(locateNativeQuestionModelTrigger(dom.window.document, root)).toBeUndefined()
    root.removeAttribute('inert')
    card.remove()
    expect(locateNativeQuestionModelTrigger(dom.window.document, root)).toBeUndefined()
    dom.window.close()
  })
  it('recognizes the disabled loading seat for cached display without enabling native interaction', () => {
    const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://fixture.invalid' })
    const { trigger } = composer(dom.window.document, 'loading-thread', 'model-a', false)
    delete trigger.dataset.codexIntelligenceTrigger
    trigger.removeAttribute('aria-haspopup')
    trigger.dataset.composerNavigationTarget = 'reasoning'
    trigger.setAttribute('aria-busy', 'true')
    trigger.setAttribute('disabled', '')
    expect(locateNativeModelProviderMountSeat(dom.window.document)?.trigger).toBe(trigger)
    expect(currentNativeComposerThreadId(dom.window.document)).toBe('loading-thread')
    expect(locateNativeModelSelectionControl(trigger)).toBeUndefined()
    trigger.removeAttribute('aria-busy')
    expect(locateNativeModelProviderMountSeat(dom.window.document)).toBeUndefined()
    dom.window.close()
  })
  it('mounts the unified reasoning trigger through deep native wrappers and rejects reasoning-only controls', () => {
    const dom = new JSDOM('<!doctype html><body></body>')
    const { trigger } = composer(dom.window.document)
    const key = '__reactFiber$test'
    const element = trigger as unknown as Record<string, unknown>
    const root = element[key] as { return: unknown }
    let fiber = root.return
    for (let depth = 0; depth < 45; depth++) fiber = { return: fiber }
    root.return = fiber
    delete trigger.dataset.codexIntelligenceTrigger
    trigger.dataset.composerNavigationTarget = 'reasoning'
    trigger.dataset.selectedReasoningEffort = 'high'
    expect(locateNativeModelProviderSeat(dom.window.document)?.trigger).toBe(trigger)
    expect(locateNativeModelSelectionControl(trigger)?.model).toBe('model-a')
    root.return = { memoizedProps: { reasoningEffort: 'high', onSelectReasoningEffort() {} } }
    expect(locateNativeModelProviderSeat(dom.window.document)).toBeUndefined()
    dom.window.close()
  })

  it('resolves main and side composers independently without choosing an ambiguous page-wide seat', () => {
    const dom = new JSDOM('<!doctype html><body></body>')
    const main = composer(dom.window.document, 'main-thread').trigger.closest<HTMLElement>(
      '[data-codex-composer-root]',
    )!
    const side = composer(dom.window.document, 'side-thread').trigger.closest<HTMLElement>(
      '[data-codex-composer-root]',
    )!
    dom.window.document.body.prepend(main)
    expect(locateNativeModelProviderSeat(dom.window.document)).toBeUndefined()
    expect(nativeModelProviderComposers(dom.window.document)).toEqual([main, side])
    expect(currentNativeComposerThreadId(dom.window.document, main)).toBe('main-thread')
    expect(currentNativeComposerThreadId(dom.window.document, side)).toBe('side-thread')
    const duplicate = side.querySelector('footer')!.cloneNode(true) as HTMLElement
    duplicate.getBoundingClientRect = side.getBoundingClientRect
    duplicate.querySelector<HTMLElement>('button')!.getBoundingClientRect = side.getBoundingClientRect
    side.append(duplicate)
    expect(nativeModelProviderComposers(dom.window.document)).toEqual([main])
    expect(currentNativeComposerThreadId(dom.window.document, side)).toBeUndefined()
    dom.window.close()
  })

  it.each([null, 'foreground-thread'])(
    'reads only the visible %s composer thread when old composers remain mounted',
    threadId => {
      const dom = new JSDOM('<!doctype html><body></body>')
      composer(dom.window.document, 'background-thread')
      const retained = dom.window.document.querySelector<HTMLElement>('[data-codex-composer-root]')!
      retained.style.display = 'none'
      const { trigger } = composer(dom.window.document, threadId)
      dom.window.document.body.append(retained)
      expect(locateNativeModelProviderSeat(dom.window.document)?.trigger).toBe(trigger)
      expect(currentNativeComposerThreadId(dom.window.document)).toBe(threadId ?? undefined)
      dom.window.close()
    },
  )

  it('does not borrow a nested composer thread or choose between conflicting markers', () => {
    const dom = new JSDOM('<!doctype html><body></body>')
    composer(dom.window.document, 'foreground-thread')
    const root = dom.window.document.querySelector<HTMLElement>('[data-codex-composer-root]')!
    root.insertAdjacentHTML(
      'beforeend',
      '<aside data-codex-composer-root data-composer-placement="thread"><i data-above-composer-conversation-id="nested-thread"></i></aside>',
    )
    expect(currentNativeComposerThreadId(dom.window.document)).toBe('foreground-thread')
    root.insertAdjacentHTML('beforeend', '<i data-above-composer-conversation-id="conflicting-thread"></i>')
    expect(currentNativeComposerThreadId(dom.window.document)).toBeUndefined()
    dom.window.close()
  })

  it.each(['sibling-footer', 'nested-footer', 'empty-composer', 'shared-wrapper', 'deep-wrappers'])(
    'keeps the model seat available with a %s layout',
    layout => {
      const dom = new JSDOM('<!doctype html><body></body>')
      const { trigger } = composer(dom.window.document)
      const footer = trigger.closest<HTMLElement>('[data-composer-footer-responsive]')!
      const root = footer.parentElement!
      const extra = dom.window.document.createElement('div')
      extra.getBoundingClientRect = root.getBoundingClientRect
      if (layout === 'empty-composer') {
        extra.dataset.codexComposerRoot = ''
        extra.dataset.composerPlacement = 'home'
        root.after(extra)
      } else if (layout === 'shared-wrapper') {
        trigger.parentElement!.append(extra)
      } else if (layout === 'deep-wrappers') {
        for (let depth = 0; depth < 5; depth++) {
          const wrapper = dom.window.document.createElement('span')
          trigger.before(wrapper)
          wrapper.append(trigger)
        }
      } else {
        extra.dataset.composerFooterResponsive = ''
        if (layout === 'sibling-footer') footer.before(extra)
        else {
          footer.before(extra)
          extra.append(footer)
        }
      }
      const seat = locateNativeModelProviderSeat(dom.window.document)
      expect(seat?.trigger).toBe(trigger)
      expect(seat?.parent.closest('[aria-haspopup]')).toBeNull()
      if (layout === 'shared-wrapper') expect(seat?.group).toBe(trigger)
      dom.window.close()
    },
  )

  it('does not choose between model controls in separate footers', () => {
    const dom = new JSDOM('<!doctype html><body></body>')
    const { trigger } = composer(dom.window.document)
    const footer = trigger.closest<HTMLElement>('[data-composer-footer-responsive]')!
    const duplicate = footer.cloneNode(true) as HTMLElement
    footer.after(duplicate)
    duplicate.getBoundingClientRect = footer.getBoundingClientRect
    duplicate.querySelector<HTMLElement>('button')!.getBoundingClientRect = trigger.getBoundingClientRect
    expect(locateNativeModelProviderSeat(dom.window.document)).toBeUndefined()
    dom.window.close()
  })

  it('ignores a model trigger outside its composer and unrelated hidden controls', () => {
    const dom = new JSDOM('<!doctype html><body></body>')
    const { trigger } = composer(dom.window.document)
    const outside = trigger.cloneNode(true) as HTMLElement
    outside.getBoundingClientRect = trigger.getBoundingClientRect
    dom.window.document.body.append(outside)
    const hidden = trigger.cloneNode(true) as HTMLElement
    hidden.getBoundingClientRect = trigger.getBoundingClientRect
    hidden.hidden = true
    trigger.after(hidden)
    expect(locateNativeModelProviderSeat(dom.window.document)?.trigger).toBe(trigger)
    trigger.remove()
    expect(locateNativeModelProviderSeat(dom.window.document)).toBeUndefined()
    dom.window.close()
  })

  it('locates only the unique visible native intelligence trigger in the composer footer', () => {
    const dom = new JSDOM(`<!doctype html><body>
      <main data-codex-composer-root data-composer-placement="thread">
        <footer data-composer-footer-responsive>
          <span id="seat"><button data-codex-intelligence-trigger="true" aria-haspopup="menu">Model</button></span>
          <button data-codex-intelligence-trigger="true">Unrelated</button>
        </footer>
      </main>
    </body>`)
    const elements = [...dom.window.document.querySelectorAll<HTMLElement>('*')]
    for (const element of elements) {
      vi.spyOn(element, 'getBoundingClientRect').mockReturnValue({
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: 20,
        bottom: 20,
        width: 20,
        height: 20,
        toJSON: () => ({}),
      })
    }
    expect(locateNativeModelProviderSeat(dom.window.document)).toEqual({
      trigger: dom.window.document.querySelector('button[aria-haspopup]'),
      group: dom.window.document.getElementById('seat'),
      parent: dom.window.document.querySelector('footer'),
    })
    dom.window.close()
  })

  it('reads supported reasoning efforts from the audited native owner', () => {
    const dom = new JSDOM('<!doctype html><body></body>')
    const { trigger } = composer(dom.window.document)
    expect(locateNativeModelSelectionControl(trigger)).toMatchObject({
      model: 'model-a',
      reasoningEffort: 'high',
      reasoningEfforts: ['low', 'high'],
    })
    dom.window.close()
  })

  it.each([['simple', 2], ['advanced', 1], ['advanced', 0]] as const)(
    'recognizes the 26.1117 unified picker in %s mode with %i power choices',
    async (menuView, powerChoiceCount) => {
      const dom = new JSDOM('<!doctype html><body></body>')
      const { trigger, selectModel } = composer(dom.window.document)
      delete trigger.dataset.codexIntelligenceTrigger
      trigger.dataset.composerNavigationTarget = 'reasoning'
      trigger.dataset.selectedReasoningEffort = 'high'
      const fiber = (trigger as unknown as Record<string, unknown>)['__reactFiber$test'] as {
        return: { memoizedProps: Record<string, unknown> }
      }
      fiber.return.memoizedProps.menuView = menuView
      // The installed 26.1117 composer automatically picks advanced when
      // there are too few power selections and no alternate service tier.
      fiber.return.memoizedProps.powerSelections = [
        { model: 'model-a', reasoningEffort: 'high' },
        { model: 'model-a', reasoningEffort: 'low' },
      ].slice(0, powerChoiceCount)
      expect(locateNativeModelProviderSeat(dom.window.document)?.trigger).toBe(trigger)
      await locateNativeModelSelectionControl(trigger)!.selectModel('model-b', 'high')
      expect(selectModel).toHaveBeenCalledWith('model-b', 'high')
      fiber.return.memoizedProps.menuView = 'unrecognized'
      expect(locateNativeModelProviderSeat(dom.window.document)).toBeUndefined()
      dom.window.close()
    },
  )

  it.each([true, false])(
    'awaits unified selection with default action %s and preserves native rejection',
    async hasDefault => {
      const dom = new JSDOM('<!doctype html><body></body>')
      const { trigger } = composer(dom.window.document)
      const fiber = (trigger as unknown as Record<string, unknown>)['__reactFiber$test'] as {
        return: { memoizedProps: Record<string, unknown> }
      }
      const props = fiber.return.memoizedProps
      delete props.onSelectReasoningEffort
      props.onSelectComplete = () => {}
      props.onBeforeSelectModel = () => true
      if (hasDefault) props.onSelectDefault = () => {}
      let finish!: (accepted: boolean) => void
      props.onSelectModel = vi.fn(() =>
        new Promise<boolean>(resolve => {
          finish = resolve
        })
      )
      const control = locateNativeModelSelectionControl(trigger)!
      const pending = control.selectModel('model-a', 'high')
      finish(false)
      await expect(pending).rejects.toThrow('Native model update was rejected')
      delete props.onBeforeSelectModel
      expect(locateNativeModelSelectionControl(trigger)).toBeUndefined()
      dom.window.close()
    },
  )

  it('rejects a malformed optional default action in the unified menu owner', () => {
    const dom = new JSDOM('<!doctype html><body></body>')
    const { trigger } = composer(dom.window.document)
    const fiber = (trigger as unknown as Record<string, unknown>)['__reactFiber$test'] as {
      return: { memoizedProps: Record<string, unknown> }
    }
    const props = fiber.return.memoizedProps
    delete props.onSelectReasoningEffort
    props.onSelectComplete = () => {}
    props.onBeforeSelectModel = () => true
    props.onSelectDefault = 'invalid'
    expect(locateNativeModelSelectionControl(trigger)).toBeUndefined()
    dom.window.close()
  })

  it('fails closed for the superseded build-7119 owner shape', () => {
    const dom = new JSDOM('<!doctype html><body></body>')
    const { trigger } = composer(dom.window.document)
    const fiber = (trigger as unknown as Record<string, unknown>)['__reactFiber$test'] as {
      return: { memoizedProps: Record<string, unknown> }
    }
    delete fiber.return.memoizedProps.modelOptions
    delete fiber.return.memoizedProps.powerSelections
    delete fiber.return.memoizedProps.menuView
    delete fiber.return.memoizedProps.open
    delete fiber.return.memoizedProps.onSelectModelOption
    delete fiber.return.memoizedProps.onToggleMenuView
    expect(locateNativeModelSelectionControl(trigger)).toBeUndefined()
    dom.window.close()
  })

  it('fails closed for ambiguous triggers', () => {
    const dom = new JSDOM(`<!doctype html><body>
      <main data-codex-composer-root data-composer-placement="thread">
        <footer data-composer-footer-responsive>
          <button data-codex-intelligence-trigger="true" aria-haspopup="menu">One</button>
          <button data-codex-intelligence-trigger="true" aria-haspopup="menu">Two</button>
        </footer>
      </main>
    </body>`)
    for (const element of dom.window.document.querySelectorAll<HTMLElement>('*')) {
      vi.spyOn(element, 'getBoundingClientRect').mockReturnValue({
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: 20,
        bottom: 20,
        width: 20,
        height: 20,
        toJSON: () => ({}),
      })
    }
    expect(locateNativeModelProviderSeat(dom.window.document)).toBeUndefined()
    dom.window.close()
  })

  it('rediscovers the trigger hidden by the owning selector', () => {
    const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://example.test/' })
    const { trigger } = composer(dom.window.document)
    trigger.hidden = true
    trigger.dataset.cordisxModelProviderHidden = 'true'
    expect(locateNativeModelProviderSeat(dom.window.document)?.trigger).toBe(trigger)
    dom.window.close()
  })

  it.each([true, false])(
    'mounts inside the 26.1204 absolute pointer-events-none control slot when context ring present=%s',
    hasContextRing => {
      const dom = new JSDOM('<!doctype html><body></body>')
      const { trigger } = composer(dom.window.document)
      delete trigger.dataset.codexIntelligenceTrigger
      trigger.dataset.composerNavigationTarget = 'reasoning'
      trigger.dataset.selectedReasoningEffort = 'xhigh'
      const footer = trigger.closest<HTMLElement>('[data-composer-footer-responsive]')!
      const outer = dom.window.document.createElement('span')
      outer.className = 'relative flex min-w-token-button-composer items-center grow-2 flex-row-reverse'
      const container = dom.window.document.createElement('span')
      container.className = '@container/composer-control h-token-button-composer w-px min-w-0 grow'
      const slot = dom.window.document.createElement('span')
      slot.className =
        'pointer-events-none absolute inset-0 flex items-center *:pointer-events-auto *:shrink-0 justify-end @container/composer-control-slot'
      const spacer = dom.window.document.createElement('span')
      spacer.setAttribute('aria-hidden', 'true')
      spacer.className = 'invisible max-w-full shrink-0'
      if (hasContextRing) {
        const ring = dom.window.document.createElement('span')
        ring.innerHTML = '<span aria-label="Context usage: 44%"></span>'
        slot.append(ring)
      }
      slot.append(trigger)
      container.append(slot)
      outer.append(container, spacer)
      footer.replaceChildren(outer)
      const rect = footer.getBoundingClientRect
      for (const el of [outer, container, slot, spacer]) el.getBoundingClientRect = rect
      const seat = locateNativeModelProviderMountSeat(dom.window.document)
      expect(seat).toEqual({ trigger, group: trigger, parent: slot })
      dom.window.close()
    },
  )
})
