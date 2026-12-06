import { type SyntheticEvent, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import type { ModelProviderModelV1, ModelProviderV1 } from '@cordisx/protocol/model-providers/v1'
import type { ModelProviderRegistry } from './model-providers.js'
import {
  modelProviderSelectionDisplay,
  nativeModelsForProvider,
  selectionModelForProvider,
} from './model-provider-selection.js'
import { HostBrandIcon } from './host-ui/HostBrandIcon.js'
import { BrainIcon } from './host-ui/BrainIcon.js'
import { CodexBrandIcon } from './host-ui/CodexBrandIcon.js'
import { HostIcon } from './host-ui/HostIcon.js'
import { HostMenuSurface } from './host-ui/HostMenu.js'
import {
  modelChoiceImageTitle,
  ModelImageCapabilityBadge,
  ModelImageCapabilityNote,
  modelImageInputCapability,
  resolveDisplayedImageInputCapability,
} from './model-image-capability.js'
import { ModelBrandIcon } from './host-ui/ModelBrandIcon.js'
import { matchesSearchableTerms, MenuChoiceRow, MenuSearchRow, searchableTerms } from './host-ui/SearchableMenu.js'
import { ProviderAction } from './model-provider-actions.js'
import { modelProviderCopy } from './model-provider-copy.js'
import { useModelProviderNotifications } from './model-provider-notifications.js'
import { friendlyModelLabel } from './adapter/native-model-provider-seat.js'
import { nativeModelProviderInteractionAllowed } from './adapter/native-model-provider-interaction.js'
import { ProviderReasoningSlider } from './model-provider-reasoning.js'
import type { NativeProviderSubmitConfirmation, NativeSubmissionRejection } from './native-provider-selection-client.js'
import css from './model-providers.css?inline'
import { inferModelBrand } from '../model-selector-branding.js'
import type { ModelReasoningCapabilities } from '../model-reasoning-capabilities.js'
import { ProviderMenuLabel, providerMenuLabel } from './model-provider-menu-label.js'
import { ModelStartupIcon } from './model-startup-status.js'
import { startupExecutionAvailable, startupPageActionAvailable } from './model-startup-store.js'
import { managerCopy } from './ui-copy.js'
import { NativeLogicalContinuationDialog } from './native-logical-continuation-dialog.js'

export interface NativeProviderModelOption {
  readonly id: string
  readonly label: string
  readonly disabled: boolean
  readonly supportsFastMode?: boolean
  readonly reasoningCapabilities?: ModelReasoningCapabilities
  readonly defaultReasoningEffort?: string
}

export interface NativeModelAssignment {
  readonly providerId: string
  readonly model: string
}

export interface ProviderSelectionSnapshot {
  readonly available: boolean
  readonly threadId?: string
  readonly modelProvider?: string
  readonly model?: string
  readonly modelLabel?: string | undefined
  readonly providerLabel?: string | undefined
  readonly nativeModels?: readonly NativeProviderModelOption[]
  readonly providerSwitchAvailable?: boolean
  readonly nativeModelsScope?: 'active-provider' | 'global'
  readonly nativeModelsProviderId?: string
  readonly nativeModelAssignments?: readonly NativeModelAssignment[]
  readonly reasoningEffort?: string
  readonly reasoningEfforts?: readonly string[]
  readonly pendingReasoningEffort?: string
  readonly serviceTier?: 'priority' | null
  readonly nextSend?: import('./native-provider-selection-client.js').NativeProviderSelectionProjection['nextSend']
  readonly selectionLocked?: boolean
  readonly busy: boolean
  readonly pendingProviderId?: string
  readonly pendingModel?: string
  readonly pendingProviderIntent?: Readonly<{ providerId: string; generation: number }>
  readonly confirmation?: NativeProviderSubmitConfirmation
  readonly submissionError?: NativeSubmissionRejection
  readonly pendingCreation?: import('./adapter/native-composer-creation.js').NativeComposerCreationSelection | undefined
  readonly creationDisplay?: import('./native-composer-creation-handoff.js').NativeComposerCreationDisplay | undefined
  readonly cachedDisplay?: import('./native-session-display-cache.js').NativeSessionDisplay | undefined
  readonly draftPreference?: Readonly<{
    readonly model?: string
    readonly providerId: string
    readonly generation: number
    readonly revision: number
  }>
}

export interface ProviderSelectionTransport {
  getSnapshot(): ProviderSelectionSnapshot
  subscribe(listener: () => void): () => void
  select(
    target: { readonly providerId: string; readonly model: string },
    options?: Readonly<{ source: 'preference'; expectedRevision: number }>,
  ): Promise<'accepted' | 'busy' | 'unavailable'>
  selectReasoningEffort(reasoningEffort: string): Promise<'accepted' | 'busy' | 'unavailable'>
  selectFastMode(enabled: boolean): Promise<'accepted' | 'busy' | 'unavailable'>
  cancelProviderIntent?(): Promise<'accepted' | 'busy' | 'unavailable'>
  confirmSubmission?(confirmed: boolean): void
  confirmLogicalSubmission?(
    mode: 'linked' | 'fork' | undefined,
    remember?: 'conversation' | 'profile' | 'inherit',
    channelCode?: string,
  ): void
  openLogicalSource?(sessionId: string): Promise<'accepted' | 'unavailable'>
  logicalPrevious?(threadId: string): Promise<string | undefined>
  logicalNext?(threadId: string): Promise<string | undefined>
}

export { selectionModelForProvider } from './model-provider-selection.js'
export { providerMenuLabel } from './model-provider-menu-label.js'

export interface ProviderDisplayOrder {
  readonly usable: boolean
  readonly favorite: boolean
}

/** Keeps unusable rows visible first and places usable favorites nearest the bottom trigger. */
export function orderProviderRows<Row extends ProviderDisplayOrder>(rows: readonly Row[]): readonly Row[] {
  return [
    ...rows.filter(row => !row.usable),
    ...rows.filter(row => row.usable && !row.favorite),
    ...rows.filter(row => row.usable && row.favorite),
  ]
}

export { nativeModelsForProvider } from './model-provider-selection.js'
export { type ModelImageInputCapability, modelImageInputCapability } from './model-image-capability.js'

export function ModelProviderSelector({ registry, transport, locale, suspended = false }: {
  readonly registry: ModelProviderRegistry
  readonly transport: ProviderSelectionTransport
  readonly locale: string
  readonly suspended?: boolean
}) {
  const catalog = useSyncExternalStore(registry.subscribe, registry.snapshot)
  const native = useSyncExternalStore(listener => transport.subscribe(listener), () => transport.getSnapshot())
  const [open, setOpen] = useState<'provider' | 'model'>()
  const [previous, setPrevious] = useState<string | undefined>()
  const [next, setNext] = useState<string | undefined>()
  useEffect(() => {
    let live = true
    setPrevious(undefined)
    setNext(undefined)
    if (native.threadId && transport.logicalPrevious) {
      void transport.logicalPrevious(native.threadId).then(source => {
        if (live) setPrevious(source)
      }).catch(() => {})
    }
    if (native.threadId && transport.logicalNext) {
      void transport.logicalNext(native.threadId).then(destination => {
        if (live) setNext(destination)
      }).catch(() => {})
    }
    return () => {
      live = false
    }
  }, [native.threadId, native.busy, native.submissionError, native.confirmation?.confirmationId, transport])
  const [providerQuery, setProviderQuery] = useState('')
  const [modelQuery, setModelQuery] = useState('')
  const [modelExpanded, setModelExpanded] = useState(false)
  const [switching, setSwitching] = useState(false)
  const [fastActionPending, setFastActionPending] = useState(false)
  const anchor = useRef<HTMLDivElement>(null)
  const feedback = useModelProviderNotifications(anchor, locale, native.threadId)
  const returnFocus = useRef<HTMLButtonElement>(null)
  const providerTrigger = useRef<HTMLButtonElement>(null)
  const modelTrigger = useRef<HTMLButtonElement>(null)
  const providerSearch = useRef<HTMLInputElement>(null)
  const modelSearch = useRef<HTMLInputElement>(null)
  const modelOptionsId = `cxmp-model-options-${useId().replace(/:/g, '')}`
  const operation = useRef(0)
  const reasoningInFlight = useRef<Promise<void> | undefined>(undefined)
  const fastActionInFlight = useRef<number | undefined>(undefined)
  const attemptedDraftPreference = useRef<string | undefined>(undefined)
  const boundCreation = native.available && native.threadId !== undefined
    && native.modelProvider !== undefined && native.model !== undefined
  const creationReadOnly = native.pendingCreation !== undefined
    || native.creationDisplay !== undefined && !boundCreation
  const canInteract = () => !suspended && !creationReadOnly && nativeModelProviderInteractionAllowed(anchor.current)
  const blockInteraction = (event: SyntheticEvent) => {
    // Portal events still traverse this React ancestor. The confirmation must
    // remain interactive while its modal correctly blocks the Composer seat.
    const confirmation = event.target instanceof Element ? event.target.closest<HTMLElement>('.cxmp-confirm') : null
    if (native.confirmation?.logical && nativeModelProviderInteractionAllowed(confirmation)) return
    if (canInteract()) return
    event.preventDefault()
    event.stopPropagation()
  }
  const copy = modelProviderCopy(locale)
  const {
    selected,
    providerIntent,
    effectiveModel,
    selectedModelLabel,
    providerLabel,
    pendingProviderId,
    pendingModelId,
    queued,
    displayedProvider,
    displayedProviderId,
    displayedProviderLabel,
    displayedModel,
    displayedModelId,
    displayedModelLabel,
    menuProvider,
    menuModels,
    disclosedModel,
    disclosedModelLabel,
    displayedNativeModel,
    reasoningEfforts,
    reasoningEffort,
  } = modelProviderSelectionDisplay(native, catalog.providers, copy)
  const showModelSearch = menuModels.length > 8
  const modelTerms = showModelSearch ? searchableTerms(modelQuery, locale) : []
  const filteredModels = open === 'model'
    ? menuModels.filter(model => {
      const label = friendlyModelLabel(model.label).toLocaleLowerCase(locale)
      return modelTerms.every(term => label.includes(term))
    })
    : []
  const supportsFastMode = displayedNativeModel?.supportsFastMode === true
  const imageInputCapability = resolveDisplayedImageInputCapability({
    available: native.available,
    creationReadOnly,
    providerId: displayedProviderId,
    catalogModel: displayedProvider?.models.find(model => model.id === displayedModelId),
  })
  const matchingCreation = native.creationDisplay && (!native.available || !native.modelProvider || !native.model
      || native.modelProvider === native.creationDisplay.providerId && native.model === native.creationDisplay.model)
    ? native.creationDisplay
    : undefined
  const fastMode = matchingCreation !== undefined
    ? (native.available && native.serviceTier !== undefined ? native.serviceTier : matchingCreation.serviceTier)
      === 'priority'
    : native.available
    ? supportsFastMode && (native.serviceTier === 'priority'
      || native.serviceTier === undefined && native.cachedDisplay?.providerId === native.modelProvider
        && native.cachedDisplay?.model === native.model && native.cachedDisplay?.serviceTier === 'priority')
    : native.cachedDisplay?.serviceTier === 'priority'
  const canQueueFast = reasoningInFlight.current !== undefined
  const fastDisabled = !native.available || !supportsFastMode || fastActionPending
    || ((native.busy || switching) && !canQueueFast)

  useEffect(() => {
    if (suspended || creationReadOnly) setOpen(undefined)
  }, [suspended, creationReadOnly])

  useEffect(() => {
    operation.current++
    reasoningInFlight.current = undefined
    fastActionInFlight.current = undefined
    setSwitching(false)
    setFastActionPending(false)
    setOpen(undefined)
    return () => {
      operation.current++
      reasoningInFlight.current = undefined
      fastActionInFlight.current = undefined
    }
  }, [native.threadId])

  useEffect(() => {
    setProviderQuery('')
    setModelQuery('')
    setModelExpanded(false)
  }, [open, native.modelProvider, pendingProviderId])

  useEffect(() => {
    if (!showModelSearch) setModelQuery('')
  }, [showModelSearch])

  useEffect(() => {
    if (native.submissionError !== undefined) {
      feedback.clear('selection')
      feedback.show('submission.rejected', native.submissionError)
    } else {
      feedback.clear('submission')
    }
  }, [native.submissionError, native.threadId, feedback.show, feedback.clear])

  useEffect(() => {
    if (catalog.error === undefined) feedback.clear('catalog')
    else if (open !== undefined) feedback.show('catalog.failed')
  }, [catalog.error, open, native.threadId, feedback.show, feedback.clear])

  useEffect(() => {
    if (native.available) feedback.clear('availability')
    else if (open !== undefined) feedback.show('routing.unavailable')
  }, [native.available, open, native.threadId, feedback.show, feedback.clear])

  const runReasoningEffort = async (effort: string) => {
    if (!canInteract()) return
    const generation = ++operation.current
    setSwitching(true)
    feedback.clear('submission')
    feedback.show('selection.pending')
    try {
      const result = await transport.selectReasoningEffort(effort)
      if (generation !== operation.current) return
      if (result !== 'accepted') {
        feedback.show(result === 'busy' ? 'selection.busy' : 'selection.failed')
      } else {
        const current = transport.getSnapshot()
        const selectedEffort = current.nextSend === undefined && current.pendingProviderId === undefined
          ? current.reasoningEffort
          : current.nextSend?.reasoningEffort ?? current.pendingReasoningEffort
        feedback.show(selectedEffort === effort ? 'reasoning.updated' : 'selection.synchronizing')
      }
    } catch {
      if (generation !== operation.current) return
      feedback.show('selection.failed')
    } finally {
      if (generation === operation.current) setSwitching(false)
    }
  }

  const selectReasoningEffort = (effort: string): Promise<void> => {
    const pending = runReasoningEffort(effort)
    reasoningInFlight.current = pending
    const clear = () => {
      if (reasoningInFlight.current === pending) reasoningInFlight.current = undefined
    }
    void pending.then(clear, clear)
    return pending
  }

  const selectFastMode = async (enabled: boolean) => {
    if (!canInteract() || fastActionInFlight.current !== undefined) return
    const pendingReasoning = reasoningInFlight.current
    const generation = ++operation.current
    fastActionInFlight.current = generation
    setFastActionPending(true)
    setSwitching(true)
    feedback.clear('selection')
    feedback.clear('submission')
    try {
      if (pendingReasoning !== undefined) await pendingReasoning
      if (generation !== operation.current || !canInteract()) return
      const result = await transport.selectFastMode(enabled)
      if (generation !== operation.current) return
      if (result !== 'accepted') feedback.show(result === 'busy' ? 'selection.busy' : 'selection.failed')
    } catch {
      if (generation === operation.current) feedback.show('selection.failed')
    } finally {
      if (fastActionInFlight.current === generation) {
        fastActionInFlight.current = undefined
        setFastActionPending(false)
      }
      if (generation === operation.current) setSwitching(false)
    }
  }

  const apply = async (provider: Pick<ModelProviderV1, 'providerId'>, model: ModelProviderModelV1) => {
    if (!canInteract()) return
    const progress = registry.snapshot().providers.find(item => item.providerId === provider.providerId)?.startup
    if (progress && !startupExecutionAvailable(registry.snapshot().startup, progress)) return
    const generation = ++operation.current
    setSwitching(true)
    feedback.clear('submission')
    feedback.show('selection.pending')
    setOpen(undefined)
    returnFocus.current?.focus({ preventScroll: true })
    try {
      const current = transport.getSnapshot()
      const cancelPending = current.pendingProviderId !== undefined
        && current.modelProvider === provider.providerId && current.model === model.id
      // Recheck catalog membership after confirmation; revoked services never switch.
      if (
        !cancelPending
        && !(provider.providerId === 'openai'
          && nativeModelsForProvider(transport.getSnapshot(), 'openai')
            ?.some(item => item.id === model.id && !item.disabled))
        && !registry.snapshot().providers.some(item =>
          item.providerId === provider.providerId
          && item.models.some(candidate => candidate.id === model.id)
        )
      ) throw new Error('Provider retired')
      const result = await transport.select({ providerId: provider.providerId, model: model.id })
      if (generation !== operation.current) return
      if (result !== 'accepted') {
        const reason = transport.getSnapshot().submissionError
        if (reason === undefined) feedback.show(result === 'busy' ? 'selection.busy' : 'selection.failed')
        else {
          feedback.clear('selection')
          feedback.show('submission.rejected', reason)
        }
      } else {
        const selected = transport.getSnapshot()
        if (selected.pendingProviderIntent) feedback.show('intent.pending')
        else if (selected.nextSend || selected.pendingProviderId) feedback.show('selection.queued')
        else feedback.clear('selection')
      }
    } catch {
      if (generation !== operation.current) return
      feedback.show('selection.failed')
    } finally {
      if (generation === operation.current) setSwitching(false)
    }
  }

  useEffect(() => {
    // A newly discovered member must not turn a catalog update into a native selection.
    if (!canInteract()) return
    const preference = native.draftPreference
    if (providerIntent !== undefined) return
    if (registry.hasLiveSource() && preference?.model === undefined) return
    if (preference === undefined || native.threadId !== undefined || pendingProviderId !== undefined) return
    const key = `${preference.generation}:${preference.revision}:${preference.providerId}`
    const provider = preference.providerId === 'openai'
      ? {
        providerId: 'openai',
        models: nativeModelsForProvider(native, 'openai')?.filter(model => !model.disabled) ?? [],
      }
      : catalog.providers.find(candidate => candidate.providerId === preference.providerId)
    const model = provider === undefined
      ? undefined
      : preference.model === undefined
      ? selectionModelForProvider(effectiveModel, provider, locale)
      : provider.models.find(model => model.id === preference.model && (!('disabled' in model) || !model.disabled))
    if (model === undefined) {
      if (attemptedDraftPreference.current === key) attemptedDraftPreference.current = undefined
      return
    }
    if (attemptedDraftPreference.current === key) return
    attemptedDraftPreference.current = key
    void transport.select(
      { providerId: preference.providerId, model: model.id },
      { source: 'preference', expectedRevision: preference.revision },
    )
  }, [
    catalog.providers,
    effectiveModel,
    locale,
    native.draftPreference,
    native.nativeModelAssignments,
    native.nativeModels,
    pendingProviderId,
    providerIntent,
    native.threadId,
    registry,
    suspended,
    transport,
  ])

  const choose = (provider: Pick<ModelProviderV1, 'providerId'>, model: ModelProviderModelV1) => {
    void apply(provider, model)
  }

  const cancelProviderIntent = async () => {
    if (!canInteract() || switching) return
    if (!transport.cancelProviderIntent) return
    const generation = ++operation.current
    setSwitching(true)
    feedback.clear('selection')
    feedback.clear('submission')
    try {
      const result = await transport.cancelProviderIntent()
      if (generation !== operation.current) return
      if (result !== 'accepted') feedback.show(result === 'busy' ? 'selection.busy' : 'selection.failed')
      else setOpen('provider')
    } catch {
      if (generation === operation.current) feedback.show('selection.failed')
    } finally {
      if (generation === operation.current) setSwitching(false)
    }
  }

  const close = () => {
    setOpen(undefined)
  }
  const toggle = (kind: 'provider' | 'model', button: HTMLButtonElement) => {
    if (!canInteract()) return
    returnFocus.current = button
    const next = open === kind ? undefined : kind
    setOpen(next)
    // Live catalogs already invalidate the registry and reconcile periodically.
    // Avoid transferring and rebuilding the full catalog on the interaction turn.
    if (next !== undefined && !registry.hasLiveSource()) void registry.refresh()
  }
  const nativeProvider = {
    providerId: native.modelProvider ?? 'openai',
    title: providerLabel,
    models: nativeModelsForProvider(native, native.modelProvider ?? 'openai') ?? [],
  }
  const officialProvider = {
    providerId: 'openai',
    models: nativeModelsForProvider(native, 'openai')?.filter(model => !model.disabled) ?? [],
  }
  const providerRows = [
    {
      key: 'official',
      kind: 'official' as const,
      provider: officialProvider,
      label: copy.official,
      usable: officialProvider.models.length > 0,
      favorite: false,
    },
    ...(!selected && nativeProvider.providerId !== 'openai' && !registry.hasStartupProvider(nativeProvider.providerId)
      ? [{
        key: `native:${nativeProvider.providerId}`,
        kind: 'native' as const,
        provider: nativeProvider,
        label: providerLabel,
        usable: native.model !== undefined,
        favorite: false,
      }]
      : []),
    ...catalog.providers.filter(provider => provider.models.length > 0).map(provider => ({
      key: `catalog:${provider.providerId}`,
      kind: 'catalog' as const,
      provider,
      label: providerMenuLabel(provider),
      usable: true,
      favorite: provider.providerFavorite === true,
    })),
  ]
  const providerTerms = searchableTerms(providerQuery, locale)
  const orderedProviderRows = orderProviderRows(providerRows)
  const filteredProviderRows = orderedProviderRows.filter(row =>
    matchesSearchableTerms([row.label, row.provider.providerId], providerTerms, locale)
  )
  const showProviderSearch = providerRows.length > 5
  return (
    <div
      className="cxmp-selector"
      data-cordisx-model-selector-ready={!suspended ? 'true' : undefined}
      data-cordisx-model-send-eligible={Boolean(
        !creationReadOnly && native.available && displayedModelId
          && (!catalog.startup || displayedProviderId === 'openai' || displayedProvider !== undefined)
          && (displayedProviderId === 'openai' || disclosedModel !== undefined)
          && (!displayedProvider?.startup || startupExecutionAvailable(catalog.startup, displayedProvider.startup)),
      )}
      ref={anchor}
      inert={suspended}
      onPointerDownCapture={blockInteraction}
      onClickCapture={blockInteraction}
      onKeyDownCapture={blockInteraction}
      onPointerDown={event => event.stopPropagation()}
      onClick={event => event.stopPropagation()}
      onKeyDown={event => event.stopPropagation()}
    >
      <style>{css}</style>
      {previous && transport.openLogicalSource
        ? (
          <button
            type="button"
            className="cxmp-trigger cxmp-previous-trigger"
            disabled={suspended || native.busy}
            onClick={() => {
              void transport.openLogicalSource!(previous).then(result => {
                if (result !== 'accepted') feedback.show('source.failed')
              }).catch(() => feedback.show('source.failed'))
            }}
          >
            {locale.toLowerCase().startsWith('zh') ? '此前对话' : 'Earlier conversation'}
          </button>
        )
        : null}
      {next && transport.openLogicalSource
        ? (
          <button
            type="button"
            className="cxmp-trigger cxmp-previous-trigger"
            disabled={suspended || native.busy}
            onClick={() => {
              void transport.openLogicalSource!(next).then(result => {
                if (result !== 'accepted') feedback.show('source.failed')
              }).catch(() => feedback.show('source.failed'))
            }}
          >
            {locale.toLowerCase().startsWith('zh') ? '后续对话' : 'Later conversation'}
          </button>
        )
        : null}
      <button
        ref={providerTrigger}
        type="button"
        className="cxmp-trigger cxmp-provider-trigger"
        disabled={suspended || creationReadOnly}
        aria-label={`${copy.providers}: ${displayedProviderLabel}`}
        title={queued
          ? `${copy.nextSend}: ${displayedProviderLabel}. ${copy.active}: ${providerLabel}`
          : displayedProviderLabel}
        aria-haspopup="menu"
        aria-expanded={open === 'provider'}
        data-pending={pendingProviderId !== undefined || undefined}
        onClick={event => toggle('provider', event.currentTarget)}
        onKeyDown={event => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault()
            returnFocus.current = event.currentTarget
            setOpen('provider')
          }
        }}
      >
        {displayedProviderId === 'openai'
          ? <CodexBrandIcon />
          : displayedProvider?.selectorBrand !== undefined
          ? <ModelBrandIcon brand={displayedProvider.selectorBrand} kind="provider" />
          : displayedProvider?.icon
          ? <HostBrandIcon icon={displayedProvider.icon} />
          : (
            <span className="cxmp-provider-monogram" aria-hidden="true">
              {displayedProviderLabel.slice(0, 1).toUpperCase()}
            </span>
          )}
      </button>
      {fastMode
        ? (
          <button
            type="button"
            className="cxmp-fast-trigger"
            aria-label={copy.disableFastMode}
            title={copy.disableFastMode}
            aria-pressed="true"
            disabled={suspended || creationReadOnly || fastDisabled}
            aria-busy={fastActionPending}
            onClick={() => void selectFastMode(false)}
          >
            <HostIcon surfaceToken="host:bolt" token="status.info" state="active" />
          </button>
        )
        : null}
      <button
        ref={modelTrigger}
        type="button"
        className="cxmp-trigger cxmp-model-trigger"
        disabled={suspended || creationReadOnly}
        data-cordisx-model-ready={!creationReadOnly && native.available
            && displayedModel !== undefined && !switching
          ? 'true'
          : undefined}
        aria-label={`${queued ? copy.nextSend : copy.models}: ${displayedModelLabel}`}
        title={queued
          ? `${copy.nextSend}: ${displayedProviderLabel} / ${displayedModelLabel}. ${copy.active}: ${providerLabel} / ${selectedModelLabel}`
          : displayedModelLabel}
        aria-haspopup="menu"
        aria-expanded={open === 'model'}
        onClick={event => toggle('model', event.currentTarget)}
        onKeyDown={event => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault()
            returnFocus.current = event.currentTarget
            setOpen('model')
          }
        }}
      >
        <span className="cxmp-model-label">{displayedModelLabel}</span>
        <span className="cxmp-model-separator" aria-hidden="true" />
        <span className="cxmp-effort-label">{copy.reasoningEffortLabel(reasoningEffort)}</span>
      </button>
      <ModelImageCapabilityBadge
        capability={imageInputCapability}
        copy={copy}
        inert={suspended || creationReadOnly}
      />
      {
        /* Selection-only surface: no readiness rows, operation alerts or live announcements.
          Route messages through useModelProviderNotifications, never an inline fallback.
          Search/empty-result content and actual selection controls belong in the menu. */
      }
      <HostMenuSurface
        open={!suspended && !creationReadOnly && open !== undefined}
        canFocus={canInteract}
        label={open === 'provider' ? copy.providers : copy.models}
        anchorRef={anchor}
        returnFocusRef={returnFocus}
        align="end"
        className="cxmp-menu"
        onClose={close}
        onKeyDown={event => {
          if (event.key !== 'Tab') return
          const items = [
            ...event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled)'),
          ].filter(item => item.closest('[inert]') === null)
          const index = items.indexOf(document.activeElement as HTMLElement)
          const next = items[index + (event.shiftKey ? -1 : 1)]
          event.preventDefault()
          if (next) next.focus()
          else {
            close()
            returnFocus.current?.focus({ preventScroll: true })
          }
        }}
      >
        <div className={open === 'provider' ? 'cxmp-menu-scroll' : 'cxmp-model-menu-body'} aria-busy={catalog.loading}>
          {catalog.error
            ? (
              <button type="button" role="menuitem" className="cxmp-retry" onClick={() => void registry.refresh()}>
                {copy.refresh}
              </button>
            )
            : null}
          {open === 'provider'
            ? (
              <>
                {filteredProviderRows.map(row => {
                  const isSelected = row.provider.providerId === displayedProviderId
                  return (
                    <MenuChoiceRow
                      key={row.key}
                      className="cxmp-choice"
                      data-provider-id={row.provider.providerId}
                      selected={isSelected}
                      {...(isSelected ? { 'data-menu-initial': true as const } : {})}
                      disabled={Boolean(
                        switching || native.selectionLocked
                          || (native.providerSwitchAvailable === false
                            && row.provider.providerId !== native.modelProvider)
                          || !native.available || !row.usable,
                      )}
                      onSelect={() => {
                        if (row.kind === 'native') {
                          if (native.model) choose(row.provider, { id: native.model, label: selectedModelLabel })
                          return
                        }
                        const model = selectionModelForProvider(displayedModel, row.provider, locale)
                        if (model) choose(row.provider, model)
                      }}
                      leading={row.kind === 'catalog' && row.provider.startup
                        ? (
                          <ModelStartupIcon entry={row.provider.startup} state={catalog.startup} locale={locale}>
                            {row.provider.selectorBrand !== undefined
                              ? <ModelBrandIcon brand={row.provider.selectorBrand} kind="provider" />
                              : <HostBrandIcon icon={row.provider.icon} />}
                          </ModelStartupIcon>
                        )
                        : row.kind === 'official'
                        ? <CodexBrandIcon />
                        : row.kind === 'native'
                        ? (
                          <span className="cxmp-provider-monogram" aria-hidden="true">
                            {providerLabel.slice(0, 1).toUpperCase()}
                          </span>
                        )
                        : row.provider.selectorBrand !== undefined
                        ? <ModelBrandIcon brand={row.provider.selectorBrand} kind="provider" />
                        : <HostBrandIcon icon={row.provider.icon} />}
                      content={row.kind === 'catalog'
                        ? (
                          <span className="cxmp-provider-summary">
                            <ProviderMenuLabel provider={row.provider} />
                          </span>
                        )
                        : <span>{row.label}</span>}
                    />
                  )
                })}
                {providerTerms.length > 0 && filteredProviderRows.length === 0
                  ? <div className="cxmp-menu-heading" role="status">{copy.noProviderMatches}</div>
                  : null}
                {catalog.entries.map(({ key, entry, notifications }) => (
                  <ProviderAction
                    key={key}
                    entry={entry}
                    failed={copy.actionFailed}
                    available={startupPageActionAvailable(catalog.startup, key, entry.id)}
                    refresh={registry.refresh}
                    {...(notifications === undefined ? {} : { notifications })}
                  />
                ))}
              </>
            )
            : (
              <>
                {providerIntent && transport.cancelProviderIntent
                  ? (
                    <button
                      type="button"
                      className="cxmp-menu-heading"
                      disabled={switching}
                      onClick={() => void cancelProviderIntent()}
                    >
                      {managerCopy(locale, 'catalog.startup.cancelIntent')}
                    </button>
                  )
                  : null}
                {reasoningEfforts.length > 0 || displayedNativeModel !== undefined
                  ? (
                    <div className="cxmp-model-controls">
                      <button
                        type="button"
                        className="cxmp-fast-toggle"
                        aria-label={fastMode ? copy.disableFastMode : copy.enableFastMode}
                        title={fastMode ? copy.disableFastMode : copy.enableFastMode}
                        aria-pressed={fastMode}
                        disabled={fastDisabled}
                        aria-busy={fastActionPending}
                        onClick={() => void selectFastMode(!fastMode)}
                      >
                        <HostIcon
                          surfaceToken="host:bolt"
                          token="status.info"
                          state={fastMode ? 'active' : 'default'}
                        />
                      </button>
                      {reasoningEfforts.length > 0
                        ? (
                          <ProviderReasoningSlider
                            key={JSON.stringify([
                              displayedProviderId,
                              pendingModelId ?? native.model,
                              reasoningEfforts,
                            ])}
                            efforts={reasoningEfforts}
                            value={reasoningEffort}
                            disabled={!native.available || (native.selectionLocked === true && !switching)}
                            pending={switching}
                            fast={fastMode}
                            label={copy.reasoningEffort}
                            labelFor={copy.reasoningEffortLabel}
                            commit={selectReasoningEffort}
                          />
                        )
                        : null}
                    </div>
                  )
                  : null}
                <button
                  type="button"
                  className="cxmp-model-disclosure"
                  aria-expanded={modelExpanded}
                  aria-controls={modelOptionsId}
                  data-menu-initial={reasoningEfforts.length === 0 || undefined}
                  onClick={() => setModelExpanded(value => !value)}
                >
                  {modelExpanded
                    ? <BrainIcon className="cxmp-model-disclosure-leading" />
                    : (
                      <ModelBrandIcon
                        brand={disclosedModel === undefined
                          ? undefined
                          : ('selectorBrand' in disclosedModel ? disclosedModel.selectorBrand : undefined)
                            ?? inferModelBrand(disclosedModel.id, disclosedModel.label)}
                        kind="model"
                      />
                    )}
                  <span>{modelExpanded ? copy.choose : disclosedModelLabel}</span>
                  <HostIcon token="control.chevron-down" className="cxmp-model-disclosure-chevron" />
                </button>
                <ModelImageCapabilityNote capability={imageInputCapability} copy={copy} />
                <div
                  id={modelOptionsId}
                  className="cxmp-model-options"
                  data-expanded={modelExpanded || undefined}
                  aria-hidden={!modelExpanded}
                  inert={!modelExpanded}
                >
                  <div className="cxmp-model-options-inner">
                    <div className="cxmp-menu-scroll">
                      {filteredModels.map(model => {
                        const rowImageCapability = menuProvider !== undefined && displayedProviderId !== 'openai'
                          ? modelImageInputCapability(
                            'supportsImageInput' in model ? model.supportsImageInput : undefined,
                          )
                          : undefined
                        const rowLabel = friendlyModelLabel(model.label)
                        const rowTitle = modelChoiceImageTitle(rowLabel, rowImageCapability, copy)
                        return (
                          <MenuChoiceRow
                            key={model.id}
                            className="cxmp-choice cxmp-model-choice"
                            selected={model.id === displayedModelId}
                            {...(rowTitle === undefined ? {} : { title: rowTitle })}
                            disabled={Boolean(
                              !modelExpanded || !native.available || switching || native.selectionLocked
                                || ('disabled' in model && model.disabled === true)
                                || (menuProvider?.startup
                                  && !startupExecutionAvailable(catalog.startup, menuProvider.startup)),
                            )}
                            onSelect={() => {
                              const provider = menuProvider
                                ?? (pendingProviderId === 'openai' ? officialProvider : nativeProvider)
                              if (provider) choose(provider, model)
                            }}
                            leading={
                              <ModelBrandIcon
                                brand={('selectorBrand' in model ? model.selectorBrand : undefined)
                                  ?? inferModelBrand(model.id, model.label)}
                                kind="model"
                              />
                            }
                            content={<span>{rowLabel}</span>}
                          />
                        )
                      })}
                      {filteredModels.length === 0
                        ? (
                          <div className="cxmp-menu-heading" role="status">
                            {modelTerms.length ? copy.noMatches : copy.emptyModels}
                          </div>
                        )
                        : null}
                    </div>
                    {showModelSearch
                      ? (
                        <MenuSearchRow
                          inputRef={modelSearch}
                          value={modelQuery}
                          onChange={setModelQuery}
                          placeholder={copy.searchModels}
                          ariaLabel={copy.searchModels}
                          clearLabel={copy.clearSearch}
                          disabled={!modelExpanded}
                          className="cxmp-search cxmp-search-bottom"
                          clearButtonClassName="cxmp-icon-action"
                          containerSelector=".cxmp-model-options"
                          choiceSelector=".cxmp-model-choice:not(:disabled)"
                        />
                      )
                      : null}
                  </div>
                </div>
              </>
            )}
        </div>
        {open === 'provider' && showProviderSearch
          ? (
            <MenuSearchRow
              inputRef={providerSearch}
              value={providerQuery}
              onChange={setProviderQuery}
              placeholder={copy.searchProviders}
              ariaLabel={copy.searchProviders}
              clearLabel={copy.clearSearch}
              className="cxmp-search cxmp-search-bottom"
              clearButtonClassName="cxmp-icon-action"
              containerSelector=".cxmp-menu"
              choiceSelector='.cxmp-choice[role="menuitemradio"]:not(:disabled)'
            />
          )
          : null}
      </HostMenuSurface>
      {native.confirmation?.logical && transport.confirmLogicalSubmission
        ? (
          <NativeLogicalContinuationDialog
            key={native.confirmation.confirmationId}
            confirmation={native.confirmation as NativeProviderSubmitConfirmation & {
              logical: NonNullable<NativeProviderSubmitConfirmation['logical']>
            }}
            locale={locale}
            finish={(mode, remember, channelCode) => transport.confirmLogicalSubmission?.(mode, remember, channelCode)}
            {...(transport.openLogicalSource
              ? {
                openSource: async (sessionId: string) => {
                  const generation = operation.current
                  const result = await transport.openLogicalSource!(sessionId).catch(() => 'unavailable' as const)
                  if (result !== 'accepted' && generation === operation.current) feedback.show('source.failed')
                  return result
                },
              }
              : {})}
          />
        )
        : null}
    </div>
  )
}
