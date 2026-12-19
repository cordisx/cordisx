import { nativeModelProviderInteractionAllowed } from './native-model-provider-interaction.js'
import {
  isModelReasoningEffort,
  type ModelReasoningCapabilities,
  type ModelReasoningEffort,
  parseModelReasoningCapabilities,
} from '../../model-reasoning-capabilities.js'

export interface NativeModelProviderSeat {
  readonly trigger: HTMLElement
  readonly group: HTMLElement
  readonly parent: HTMLElement
}

export interface NativeModelSelectionControl {
  readonly model: string
  readonly modelLabel?: string
  readonly models: readonly {
    readonly id: string
    readonly label: string
    readonly disabled: boolean
    readonly supportsFastMode: boolean
    readonly reasoningCapabilities?: ModelReasoningCapabilities
    readonly defaultReasoningEffort?: ModelReasoningEffort
  }[]
  readonly reasoningEffort: string
  readonly reasoningEfforts: readonly string[]
  readonly serviceTier: 'priority' | null
  readonly serviceTierKnown: boolean
  selectModel(model: string, reasoningEffort?: string): Promise<void>
}

interface ReactFiber {
  readonly return?: ReactFiber | null
  readonly memoizedProps?: unknown
}

const record = (value: unknown): Record<string, unknown> | undefined => (
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
)

function reactFiber(element: HTMLElement): ReactFiber | undefined {
  const key = Object.getOwnPropertyNames(element).find(key => key.startsWith('__reactFiber$'))
  return key === undefined ? undefined : (element as unknown as Record<string, unknown>)[key] as ReactFiber | undefined
}

/** Read the execution target owned by this native composer, when exposed by Codex. */
export function nativeModelProviderExecutionHost(trigger: HTMLElement): string | undefined {
  let fiber = reactFiber(trigger)
  for (let depth = 0; fiber && depth < 128; depth++, fiber = fiber.return ?? undefined) {
    const props = record(fiber.memoizedProps)
    if (!props || !Object.hasOwn(props, 'executionTargetHostId')) continue
    const host = props.executionTargetHostId
    return typeof host === 'string' && host.length > 0 ? host : undefined
  }
  return undefined
}

function visible(element: HTMLElement): boolean {
  const view = element.ownerDocument.defaultView
  if (
    view === null || !element.isConnected
    || (element.hidden && element.dataset.cordisxModelProviderHidden !== 'true')
  ) return false
  const bounds = element.getBoundingClientRect()
  const style = view.getComputedStyle(element)
  if (element.closest('[data-cordisx-model-provider-hidden="true"]')) return true
  return bounds.width > 0 && bounds.height > 0
    && style.display !== 'none' && style.visibility !== 'hidden'
    && bounds.right > 0 && bounds.bottom > 0 && bounds.left < view.innerWidth && bounds.top < view.innerHeight
}

function reasoningEfforts(props: Record<string, unknown>, model: string): readonly string[] {
  const modelOptions = Array.isArray(props.models) ? props.models : []
  const current = modelOptions
    .map(record)
    .find(option => option?.model === model)
  const supported = Array.isArray(current?.supportedReasoningEfforts)
    ? current.supportedReasoningEfforts
    : Array.isArray(props.powerSelections)
    ? props.powerSelections
    : []
  return Object.freeze([
    ...new Set(
      supported.map(record).map(option => option?.reasoningEffort).filter(
        (effort): effort is string => typeof effort === 'string' && effort !== '',
      ),
    ),
  ])
}

function supportsFastMode(model: Record<string, unknown> | undefined): boolean {
  const additional = Array.isArray(model?.additionalSpeedTiers) ? model.additionalSpeedTiers : []
  const tiers = Array.isArray(model?.serviceTiers) ? model.serviceTiers : []
  return additional.includes('fast') || tiers.some(value => {
    const tier = record(value)
    return tier?.id === 'priority' || tier?.id === 'fast' || tier?.name === 'Fast'
  })
}

export function nativeModelReasoningCapabilities(model: Record<string, unknown> | undefined) {
  if (model === undefined) return undefined
  const supported = Array.isArray(model.supportedReasoningEfforts) ? model.supportedReasoningEfforts : undefined
  if (supported === undefined) return undefined
  return parseModelReasoningCapabilities({
    efforts: supported.map(record).map(option => option?.reasoningEffort),
    defaultEffort: model.defaultReasoningEffort,
  })
}

/** Locate the native model control by its semantic ownership, not the surrounding layout. */
export function locateNativeModelProviderSeat(
  document: Document,
  composer?: Element,
): NativeModelProviderSeat | undefined {
  const seat = locateNativeModelProviderMountSeat(document, composer)
  return seat && nativeModelProviderInteractionAllowed(seat.trigger) ? seat : undefined
}

/** Structural ownership survives the Host temporarily isolating its background. */
export function locateNativeModelProviderMountSeat(
  document: Document,
  owner?: Element,
): NativeModelProviderSeat | undefined {
  let candidates = [...document.querySelectorAll<HTMLElement>(
    'button[data-codex-intelligence-trigger="true"][aria-haspopup="menu"],'
      + 'button[data-composer-navigation-target="reasoning"][data-selected-reasoning-effort][aria-haspopup="menu"],'
      + 'button[data-composer-navigation-target="reasoning"][aria-busy="true"][disabled]',
  )].flatMap(trigger => {
    const composer = trigger.closest<HTMLElement>('[data-codex-composer-root][data-composer-placement]')
    const footer = trigger.closest<HTMLElement>('[data-composer-footer-responsive]')
    if (!composer || !footer || !composer.contains(footer) || (owner !== undefined && composer !== owner)) return []
    if (!visible(trigger) || !visible(composer) || !visible(footer)) return []
    // The current reasoning trigger also owns the unified model menu. A plain
    // reasoning-only control must never be replaced by the provider selector.
    const loading = trigger.getAttribute('aria-busy') === 'true' && trigger.hasAttribute('disabled')
    if (
      trigger.dataset.codexIntelligenceTrigger !== 'true' && !loading && !locateNativeModelSelectionControl(trigger)
    ) return []
    return [{ trigger, footer }]
  })
  // Loose semantic fallback: if Codex renames the button's data-* attributes, still locate the
  // unique visible menu trigger inside the composer footer whose React fiber owns model selection.
  if (candidates.length === 0) {
    candidates = [...document.querySelectorAll<HTMLElement>(
      '[data-codex-composer-root][data-composer-placement] [data-composer-footer-responsive] button[aria-haspopup="menu"]',
    )].flatMap(trigger => {
      if (
        trigger.closest('[data-cordisx-surface-host]') !== null
        || trigger.closest('[data-cordisx-model-provider-selector]') !== null
      ) return []
      const composer = trigger.closest<HTMLElement>('[data-codex-composer-root][data-composer-placement]')
      const footer = trigger.closest<HTMLElement>('[data-composer-footer-responsive]')
      if (!composer || !footer || !composer.contains(footer) || (owner !== undefined && composer !== owner)) return []
      if (!visible(trigger) || !visible(composer) || !visible(footer)) return []
      if (!locateNativeModelSelectionControl(trigger)) return []
      return [{ trigger, footer }]
    })
  }
  if (candidates.length !== 1) return undefined
  const { trigger, footer } = candidates[0]!
  // Include single-child event wrappers, but leave layout/overlay slot containers
  // and unrelated sibling controls intact.
  let group = trigger
  const view = trigger.ownerDocument.defaultView
  while (group.parentElement !== footer && group.parentElement?.tagName === 'SPAN') {
    const wrapper = group.parentElement
    if (wrapper.children.length !== 1) break
    if (wrapper.closest('[data-cordisx-model-provider-hidden="true"]') === null) {
      const style = view?.getComputedStyle(wrapper)
      if (
        wrapper.classList.contains('absolute')
        || wrapper.classList.contains('pointer-events-none')
        || style?.position === 'absolute'
        || style?.pointerEvents === 'none'
      ) break
    }
    group = wrapper
  }
  const parent = group.parentElement
  if (parent === null || !footer.contains(parent) || parent.closest('[data-cordisx-surface-host]') !== null) {
    return undefined
  }
  if (parent.closest('button,[role="button"],[aria-haspopup="menu"]')) return undefined
  return { trigger, group, parent }
}

/** One independently owned model seat per visible native composer; ambiguity within a composer stays closed. */
export function nativeModelProviderComposers(document: Document): readonly HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('[data-codex-composer-root][data-composer-placement]')]
    .filter(composer =>
      locateNativeModelProviderMountSeat(document, composer) !== undefined
      || locateNativeQuestionModelTrigger(document, composer) !== undefined
    )
}

/** The question card can collapse the picker into an inert measurement copy. Read it only for that card. */
export function locateNativeQuestionModelTrigger(document: Document, owner?: Element): HTMLElement | undefined {
  const candidates = [...document.querySelectorAll<HTMLElement>(
    '[data-codex-composer-root][data-composer-placement="thread"]',
  )].flatMap(composer => {
    if (
      owner !== undefined && composer !== owner || !visible(composer)
      || !nativeModelProviderInteractionAllowed(composer)
    ) return []
    const cards = [...composer.querySelectorAll<HTMLElement>('[data-codex-composer-request-navigation="true"]')]
      .filter(card =>
        card.closest('[data-codex-composer-root][data-composer-placement]') === composer
        && visible(card) && card.querySelector('[role="radiogroup"], [contenteditable="true"]') !== null
      )
    if (cards.length !== 1) return []
    return [...composer.querySelectorAll<HTMLElement>(
      'button[data-codex-intelligence-trigger="true"][aria-haspopup="menu"],'
        + 'button[data-composer-navigation-target="reasoning"][data-selected-reasoning-effort][aria-haspopup="menu"]',
    )].filter(trigger => {
      const footer = trigger.closest<HTMLElement>('[data-composer-footer-responsive]')
      const hidden = trigger.closest<HTMLElement>('[inert][aria-hidden="true"]')
      return trigger.closest('[data-codex-composer-root][data-composer-placement]') === composer
        && footer !== null && hidden !== null && footer.contains(hidden) && hidden.classList.contains('invisible')
        && locateNativeModelSelectionControl(trigger) !== undefined
    })
  })
  return candidates.length === 1 ? candidates[0] : undefined
}

/** Retained background composers must not supply the foreground submission's thread. */
export function currentNativeComposerThreadId(document: Document, owner?: Element): string | undefined {
  const trigger = locateNativeModelProviderMountSeat(document, owner)?.trigger
    ?? locateNativeQuestionModelTrigger(document, owner)
  const composer = trigger?.closest(
    '[data-codex-composer-root][data-composer-placement]',
  )
  if (!composer) return undefined
  return nativeComposerThreadId(composer)
}

/** Read an explicitly owned composer without requiring a model-control seat. */
export function nativeComposerThreadId(composer: Element): string | undefined {
  const values = new Set(
    [...composer.querySelectorAll('[data-above-composer-conversation-id]')]
      .filter(element => element.closest('[data-codex-composer-root][data-composer-placement]') === composer)
      .map(element => element.getAttribute('data-above-composer-conversation-id'))
      .filter((value): value is string => value !== null && value !== ''),
  )
  return values.size === 1 ? [...values][0] : undefined
}

/** Native menu owner contracts: separate effort selection and unified model/effort selection. */
export function locateNativeModelSelectionControl(trigger: HTMLElement): NativeModelSelectionControl | undefined {
  let fiber: ReactFiber | null | undefined = reactFiber(trigger)
  for (let depth = 0; fiber !== undefined && fiber !== null && depth < 96; depth += 1, fiber = fiber.return) {
    const props = record(fiber.memoizedProps)
    const model = props?.model
    const reasoningEffort = props?.reasoningEffort
    const selectModel = props?.onSelectModel
    const unified = typeof props?.onSelectComplete === 'function'
      && typeof props.onBeforeSelectModel === 'function'
      && (props.onSelectDefault === undefined || typeof props.onSelectDefault === 'function')
    if (
      (props?.showReasoningEffortControls === true
        || props?.showReasoningEffortControls === undefined && unified)
      // Codex 26.1117 uses the same unified picker in advanced mode when the
      // selected model has fewer than two power choices. The owner callbacks
      // and model data remain identical in both modes.
      && (props.menuView === 'simple' || props.menuView === 'advanced')
      && typeof props.open === 'boolean'
      && typeof model === 'string' && model !== ''
      && typeof reasoningEffort === 'string' && reasoningEffort !== ''
      && Array.isArray(props.models)
      && Array.isArray(props.modelOptions)
      && Array.isArray(props.powerSelections)
      && typeof selectModel === 'function'
      && typeof props.onSelectModelOption === 'function'
      && (typeof props.onSelectReasoningEffort === 'function' || unified)
      && typeof props.onToggleMenuView === 'function'
    ) {
      const models = props.models
      return {
        model,
        ...modelPresentation(models, model),
        models: props.modelOptions.map(record).flatMap(option => {
          const item = record(option?.model)
          if (typeof item?.model !== 'string' || item.hidden === true) return []
          const metadata = models.map(record).find(candidate => candidate?.model === item.model) ?? item
          const label = modelPresentation([metadata], item.model).modelLabel
          const defaultReasoningEffort = metadata?.defaultReasoningEffort
          return label
            ? [{
              id: item.model,
              label,
              disabled: props.modelOptionsDisabled === true || option?.disabledReason != null,
              supportsFastMode: supportsFastMode(metadata),
              ...(isModelReasoningEffort(defaultReasoningEffort) ? { defaultReasoningEffort } : {}),
              ...(() => {
                const reasoningCapabilities = nativeModelReasoningCapabilities(metadata)
                return reasoningCapabilities === undefined ? {} : { reasoningCapabilities }
              })(),
            }]
            : []
        }),
        reasoningEffort,
        reasoningEfforts: reasoningEfforts(props, model),
        serviceTier: props.selectedServiceTier === 'priority' ? 'priority' : null,
        serviceTierKnown: Object.hasOwn(props, 'selectedServiceTier')
          && (props.selectedServiceTier === null || props.selectedServiceTier === 'priority'),
        selectModel: async (nextModel, nextReasoningEffort) => {
          if (await selectModel(nextModel, nextReasoningEffort) === false) {
            throw new Error('Native model update was rejected')
          }
        },
      }
    }
  }
  return undefined
}

function modelPresentation(models: readonly unknown[], model: string): { readonly modelLabel?: string } {
  const label = models.map(record).find(option => option?.model === model)?.displayName
  return typeof label === 'string' && label.trim() !== '' && label !== model
    ? { modelLabel: friendlyModelLabel(label) }
    : {}
}

export function friendlyModelLabel(label: string): string {
  return label.replace(/\s*\[[^\]]*\]/g, '').trim()
}

/** Native utility classes can override the UA hidden rule; restore the exact inline declaration on retirement. */
export function hideNativeModelProviderTrigger(trigger: HTMLElement): () => void {
  const hidden = trigger.hidden
  const display = trigger.style.getPropertyValue('display')
  const priority = trigger.style.getPropertyPriority('display')
  const visibility = trigger.style.getPropertyValue('visibility')
  const visibilityPriority = trigger.style.getPropertyPriority('visibility')
  const pointerEvents = trigger.style.getPropertyValue('pointer-events')
  const pointerPriority = trigger.style.getPropertyPriority('pointer-events')
  const ariaHidden = trigger.getAttribute('aria-hidden')
  trigger.dataset.cordisxModelProviderHidden = 'true'
  trigger.hidden = true
  trigger.style.setProperty('display', 'none', 'important')
  trigger.style.setProperty('visibility', 'hidden', 'important')
  trigger.style.setProperty('pointer-events', 'none', 'important')
  trigger.setAttribute('aria-hidden', 'true')
  return () => {
    trigger.hidden = hidden
    if (display) trigger.style.setProperty('display', display, priority)
    else trigger.style.removeProperty('display')
    if (visibility) trigger.style.setProperty('visibility', visibility, visibilityPriority)
    else trigger.style.removeProperty('visibility')
    if (pointerEvents) trigger.style.setProperty('pointer-events', pointerEvents, pointerPriority)
    else trigger.style.removeProperty('pointer-events')
    if (ariaHidden === null) trigger.removeAttribute('aria-hidden')
    else trigger.setAttribute('aria-hidden', ariaHidden)
    delete trigger.dataset.cordisxModelProviderHidden
  }
}
