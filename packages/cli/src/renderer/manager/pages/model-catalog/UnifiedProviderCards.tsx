import { useState } from 'react'
import type { BrandIconV1 } from '@cordisx/protocol/brand-icon/v1'
import { inferModelBrand, inferProviderBrand, type ProviderBrandChoice } from '../../../../model-selector-branding.js'
import type { ModelServiceView } from '../../../../model-service-contracts.js'
import { CodexBrandIcon } from '../../../host-ui/CodexBrandIcon.js'
import { EmptyStateIllustration } from '../../../host-ui/EmptyStateIllustration.js'
import { HostBrandIcon } from '../../../host-ui/HostBrandIcon.js'
import { HostIcon } from '../../../host-ui/HostIcon.js'
import { IconButton } from '../../../host-ui/IconButton.js'
import { ModelBrandIcon } from '../../../host-ui/ModelBrandIcon.js'
import type { ModelProviderSnapshot } from '../../../model-providers.js'
import { ModelStartupIcon } from '../../../model-startup-status.js'
import type { ModelStartupState } from '../../../model-startup-store.js'
import { managerCopy } from '../../../ui-copy.js'
import { useProgressiveModelRows } from './model-service-list.js'
import { mergedSharedServiceModels, providerCapabilityBadges } from './useSharedModelServices.js'

export function formatModelCountBadge(count: number, modelsLabel: string, locale: string): string {
  return locale.startsWith('zh') ? `${count} 个模型` : `${modelsLabel}: ${count}`
}

function AgyRuntimeIcon() {
  return (
    <svg className="cordisx-host-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <path
        d="M12 2.75L14.55 9.45L21.25 12L14.55 14.55L12 21.25L9.45 14.55L2.75 12L9.45 9.45L12 2.75Z"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinejoin="round"
      />
      <circle cx="12" cy="12" r="2.2" fill="currentColor" />
    </svg>
  )
}

function FakeModelFlaskIcon() {
  return (
    <svg className="cordisx-host-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <path
        d="M9.5 3.5H14.5M10.5 3.5V8.6L5.6 17.2C4.95 18.35 5.78 19.75 7.1 19.75H16.9C18.22 19.75 19.05 18.35 18.4 17.2L13.5 8.6V3.5"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M7.8 14.75H16.2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  )
}

function CrossAppIcon() {
  return (
    <svg className="cordisx-host-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <rect x="3.5" y="3.5" width="7" height="7" rx="1.8" stroke="currentColor" strokeWidth="1.75" />
      <rect x="13.5" y="3.5" width="7" height="7" rx="1.8" stroke="currentColor" strokeWidth="1.75" />
      <rect x="3.5" y="13.5" width="7" height="7" rx="1.8" stroke="currentColor" strokeWidth="1.75" />
      <path d="M13.5 17H20.5M17 13.5V20.5" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
    </svg>
  )
}

function ProviderCapabilityIcon({ badgeId }: { readonly badgeId: string }) {
  switch (badgeId) {
    case 'rt-codex':
      return <CodexBrandIcon />
    case 'rt-claude':
      return <ModelBrandIcon brand="claude" kind="provider" />
    case 'rt-agy':
      return <AgyRuntimeIcon />
    case 'rt-dsh':
      return <ModelBrandIcon brand="deepseek" kind="provider" />
    case 'cross-app':
      return <CrossAppIcon />
    case 'fakemodel':
      return <FakeModelFlaskIcon />
    case 'managed-plugin':
      return <HostIcon token="plugins" />
    case 'key-missing':
      return <HostIcon token="permissions" />
    case 'disabled':
      return <HostIcon token="disable-plugin" />
    default:
      return <HostIcon token="runtime" />
  }
}

export function ProviderIconBadge({
  providerId,
  title,
  baseUrl,
  selectorBrand,
  icon,
  startup,
  startupState,
  locale,
  modelCount,
  modelCountLabel,
}: {
  readonly providerId: string
  readonly title: string
  readonly baseUrl?: string | undefined
  readonly selectorBrand?: ProviderBrandChoice | undefined
  readonly icon?: BrandIconV1 | undefined
  readonly startup?: ModelProviderSnapshot['providers'][number]['startup'] | undefined
  readonly startupState?: ModelStartupState | undefined
  readonly locale: string
  readonly modelCount?: number | undefined
  readonly modelCountLabel?: string | undefined
}) {
  const effectiveBrand = selectorBrand
    ?? (icon === undefined || icon === 'host:settings'
      ? inferProviderBrand({
        providerId,
        title,
        ...(baseUrl === undefined ? {} : { baseUrl }),
      })
      : undefined)
  const glyph = effectiveBrand !== undefined
    ? <ModelBrandIcon brand={effectiveBrand} kind="provider" />
    : <HostBrandIcon icon={icon ?? 'host:settings'} />
  return (
    <span className="cxms-provider-icon-box">
      <span className="cxms-provider-icon-glyph" aria-hidden="true">
        {startup
          ? <ModelStartupIcon entry={startup} state={startupState} locale={locale}>{glyph}</ModelStartupIcon>
          : glyph}
      </span>
      {modelCount !== undefined && modelCount > 0
        ? (
          <span
            className="cxms-model-count-badge"
            data-model-count={modelCount}
            title={modelCountLabel}
            aria-label={modelCountLabel}
          >
            {modelCount}
          </span>
        )
        : null}
    </span>
  )
}

export function ProviderCapabilityPills({
  providerId,
  sharedService,
  locale,
}: {
  readonly providerId: string
  readonly sharedService: ModelServiceView | undefined
  readonly locale: string
}) {
  const badges = providerCapabilityBadges(providerId, sharedService, locale)
  if (badges.length === 0) return null
  return (
    <span className="cxms-provider-pills">
      {badges.map(badge => (
        <span
          key={badge.id}
          className="cxms-tag-icon"
          role="img"
          data-badge-id={badge.id}
          data-tone={badge.tone ?? 'runtime'}
          title={badge.label}
          aria-label={badge.label}
        >
          <ProviderCapabilityIcon badgeId={badge.id} />
        </span>
      ))}
    </span>
  )
}

export function SharedServiceIconActions({
  sharedService,
  locale,
  canMutateShared = false,
  editingLocked = false,
  onEditShared,
  onDeleteShared,
}: {
  readonly sharedService: ModelServiceView
  readonly locale: string
  readonly canMutateShared?: boolean | undefined
  readonly editingLocked?: boolean | undefined
  readonly onEditShared?: (() => void) | undefined
  readonly onDeleteShared?: (() => void) | undefined
}) {
  const t = (key: Parameters<typeof managerCopy>[1]) => managerCopy(locale, key)
  const editLabel = `${t('catalog.sharedServiceEdit')} ${sharedService.displayName}`
  const deleteLabel = `${t('catalog.sharedServiceDelete')} ${sharedService.displayName}`
  return (
    <div
      className="cxms-shared-actions"
      onClick={event => event.stopPropagation()}
    >
      <IconButton
        tag="button"
        icon="edit"
        className="cxms-action-icon"
        data-action="edit"
        label={editLabel}
        disabled={!canMutateShared || editingLocked}
        onClick={event => {
          event.stopPropagation()
          onEditShared?.()
        }}
      />
      <IconButton
        tag="button"
        icon="delete"
        theme="danger"
        className="cxms-action-icon cxms-action-danger"
        data-action="delete"
        label={deleteLabel}
        disabled={!canMutateShared || editingLocked}
        onClick={event => {
          event.stopPropagation()
          onDeleteShared?.()
        }}
      />
    </div>
  )
}

export function CopyModelIdButton({ modelId, locale }: {
  readonly modelId: string
  readonly locale: string
}) {
  const [copied, setCopied] = useState(false)
  const zh = locale.startsWith('zh')
  const label = copied
    ? (zh ? `已复制 ${modelId}` : `Copied ${modelId}`)
    : (zh ? `复制模型 ID ${modelId}` : `Copy model ID ${modelId}`)
  return (
    <button
      type="button"
      className="cxms-copy-model-id"
      data-copied={copied}
      aria-label={label}
      title={label}
      onClick={event => {
        event.stopPropagation()
        void globalThis.navigator?.clipboard?.writeText?.(modelId)?.then(
          () => {
            setCopied(true)
            setTimeout(() => setCopied(false), 1400)
          },
          () => undefined,
        )
      }}
    >
      <HostIcon token="copy" />
    </button>
  )
}

export function UnifiedProviderCard({
  provider,
  sharedService,
  modelsLabel,
  readOnly,
  bindingState,
  emptyLabel,
  expanded,
  onExpandedChange,
  resetKey,
  startupState,
  locale,
  sourceModelCount,
  canMutateShared = false,
  editingLocked = false,
  onEditShared,
  onDeleteShared,
}: {
  readonly provider: ModelProviderSnapshot['providers'][number]
  readonly sharedService?: ModelServiceView | undefined
  readonly modelsLabel: string
  readonly readOnly?: string | undefined
  readonly bindingState: string
  readonly emptyLabel: string
  readonly expanded: boolean
  readonly onExpandedChange: (open: boolean) => void
  readonly resetKey: string
  readonly startupState?: ModelProviderSnapshot['startup'] | undefined
  readonly locale: string
  readonly sourceModelCount: number
  readonly canMutateShared?: boolean | undefined
  readonly editingLocked?: boolean | undefined
  readonly onEditShared?: (() => void) | undefined
  readonly onDeleteShared?: (() => void) | undefined
}) {
  const title = sharedService?.displayName ?? provider.title
  const canExpand = provider.models.length > 0
  const effectiveExpanded = canExpand && expanded
  const rows = useProgressiveModelRows(provider.models.length, resetKey)
  const contentId = `cxms-provider-${provider.providerId.replace(/[^a-zA-Z0-9_-]/g, '-')}`
  const displayCount = sourceModelCount > 0 ? sourceModelCount : provider.models.length
  const showCountBadge = canExpand && displayCount > 0
  return (
    <section
      className="cxmp-provider-detail cxms-provider cxms-card"
      data-catalog-binding={bindingState}
      data-expanded={effectiveExpanded}
      data-enabled={sharedService === undefined ? true : sharedService.enabled}
      {...(sharedService === undefined ? {} : { 'data-shared-model-service': sharedService.id })}
    >
      <header className="cxms-provider-header">
        <button
          type="button"
          className="cxms-provider-toggle"
          aria-expanded={effectiveExpanded}
          aria-controls={contentId}
          disabled={!canExpand}
          onClick={() => onExpandedChange(!effectiveExpanded)}
        >
          <ProviderIconBadge
            providerId={provider.providerId}
            title={title}
            baseUrl={sharedService?.baseUrl}
            selectorBrand={provider.selectorBrand}
            icon={provider.icon}
            startup={provider.startup}
            startupState={startupState}
            locale={locale}
            modelCount={showCountBadge ? displayCount : undefined}
            modelCountLabel={showCountBadge ? formatModelCountBadge(displayCount, modelsLabel, locale) : undefined}
          />
          <span className="cxms-provider-title-block">
            <span className="cxms-provider-identity">
              <strong>{title}</strong>
              {title.toLocaleLowerCase() === provider.providerId.toLocaleLowerCase()
                ? null
                : <code>{provider.providerId}</code>}
            </span>
            <ProviderCapabilityPills
              providerId={provider.providerId}
              sharedService={sharedService}
              locale={locale}
            />
          </span>
          <span className="cxms-provider-trailing">
            {!canExpand && !provider.startup
              ? (
                <span className="cxms-model-count">
                  <span className="cxms-model-empty">
                    <EmptyStateIllustration family="model-services" compact />
                    {emptyLabel}
                  </span>
                </span>
              )
              : null}
            <span className="cxms-disclosure-mark" aria-hidden="true" />
          </span>
        </button>
        {sharedService
          ? (
            <SharedServiceIconActions
              sharedService={sharedService}
              locale={locale}
              canMutateShared={canMutateShared}
              editingLocked={editingLocked}
              onEditShared={onEditShared}
              onDeleteShared={onDeleteShared}
            />
          )
          : null}
      </header>
      <div id={contentId} className="cxms-card-body" hidden={!effectiveExpanded}>
        {readOnly ? <p className="cxmc-muted">{readOnly}</p> : null}
        <ul className="cxms-model-list" aria-label={`${title} · ${modelsLabel}`}>
          {provider.models.slice(0, rows.limit).map(model => {
            const isDefault = provider.defaultModelId !== undefined && provider.defaultModelId === model.id
            const showSlug = model.label.toLocaleLowerCase() !== model.id.toLocaleLowerCase()
            return (
              <li key={model.id} data-model-id={model.id}>
                <span className="cxms-model-icon-box" aria-hidden="true">
                  <ModelBrandIcon brand={model.selectorBrand ?? inferModelBrand(model.id, model.label)} kind="model" />
                </span>
                <span className="cxms-model-identity">
                  <strong>{model.label}</strong>
                </span>
                <span className="cxms-model-meta">
                  {showSlug ? <span className="cxms-model-slug">{model.id}</span> : null}
                  {isDefault
                    ? (
                      <span className="cxms-pill" data-tone="accent">
                        {locale.startsWith('zh') ? '默认' : 'Default'}
                      </span>
                    )
                    : null}
                  {model.group ? <small className="cxms-model-group">{model.group}</small> : null}
                  <CopyModelIdButton modelId={model.id} locale={locale} />
                </span>
              </li>
            )
          })}
          {rows.sentinel ? <li ref={rows.sentinel} className="cxms-list-sentinel" aria-hidden="true" /> : null}
        </ul>
      </div>
    </section>
  )
}

export function sharedServiceToProviderSnapshot(
  service: ModelServiceView,
  query: string,
  matchesService: boolean,
): {
  readonly provider: ModelProviderSnapshot['providers'][number]
  readonly sourceModelCount: number
} {
  const allIds = mergedSharedServiceModels(service)
  const visibleIds = query === '' || matchesService
    ? allIds
    : allIds.filter(id => id.normalize('NFKC').toLocaleLowerCase().includes(query))
  const brand = inferProviderBrand({
    providerId: service.id,
    baseUrl: service.baseUrl,
    title: service.displayName,
  })
  return {
    sourceModelCount: allIds.length,
    provider: {
      providerId: service.id,
      title: service.displayName,
      icon: 'host:settings',
      providerFavorite: false,
      ...(brand === undefined ? {} : { selectorBrand: brand }),
      ...(allIds[0] === undefined ? {} : { defaultModelId: allIds[0] }),
      models: visibleIds.map(id => ({ id, label: id })),
    },
  }
}
