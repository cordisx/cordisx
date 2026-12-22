import { type ReactNode, useEffect, useMemo, useState } from 'react'
import type { BrandIconV1 } from '@cordisx/protocol/brand-icon/v1'
import { inferModelBrand, inferProviderBrand, type ProviderBrandChoice } from '../../../../model-selector-branding.js'
import type { ModelServiceView } from '../../../../model-service-contracts.js'
import type { QuotaEntry } from '../../../../quota/types.js'
import { QuotaWindowChips } from '../../components/QuotaWindowChips.js'
import { quotaEntryBrand } from '../../components/quota-format.js'
import { CodexBrandIcon } from '../../../host-ui/CodexBrandIcon.js'
import { EmptyStateIllustration } from '../../../host-ui/EmptyStateIllustration.js'
import { HostBrandIcon } from '../../../host-ui/HostBrandIcon.js'
import { HostIcon } from '../../../host-ui/HostIcon.js'
import { IconButton } from '../../../host-ui/IconButton.js'
import { ModelBrandIcon } from '../../../host-ui/ModelBrandIcon.js'
import { modelProviderCopy } from '../../../model-provider-copy.js'
import type { ModelProviderSnapshot } from '../../../model-providers.js'
import { ModelStartupIcon } from '../../../model-startup-status.js'
import type { ModelStartupState } from '../../../model-startup-store.js'
import { managerCopy } from '../../../ui-copy.js'
import { useProgressiveModelRows } from './model-service-list.js'
import {
  partitionAndOrderModels,
  type ProviderModelPreferencesHandle,
  resolveEffectiveDefaultModelId,
} from './useModelPreferences.js'
import { mergedSharedServiceModels, providerCapabilityBadges } from './useSharedModelServices.js'

export function formatModelCountBadge(count: number, modelsLabel: string, locale: string): string {
  return locale.startsWith('zh') ? `${count} 个模型` : `${modelsLabel}: ${count}`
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

function EyeIcon() {
  return (
    <svg className="cordisx-host-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <path
        d="M2.5 12C4.6 7.9 8.1 5.75 12 5.75C15.9 5.75 19.4 7.9 21.5 12C19.4 16.1 15.9 18.25 12 18.25C8.1 18.25 4.6 16.1 2.5 12Z"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
      <circle cx="12" cy="12" r="2.75" stroke="currentColor" strokeWidth="1.7" />
    </svg>
  )
}

function EyeOffIcon() {
  return (
    <svg className="cordisx-host-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <path
        d="M3.5 3.5L20.5 20.5"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
      <path
        d="M10.4 6C10.92 5.84 11.45 5.75 12 5.75C15.9 5.75 19.4 7.9 21.5 12C20.66 13.63 19.55 15 18.24 16.03M14.2 14.2C13.62 14.72 12.85 15 12 15C10.34 15 9 13.66 9 12C9 11.15 9.28 10.38 9.8 9.8M6.62 7.55C4.95 8.65 3.54 10.17 2.5 12C4.6 16.1 8.1 18.25 12 18.25C13.43 18.25 14.8 17.96 16.07 17.42"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function normalizeGroupToken(value: string): string {
  return value
    .normalize('NFKC')
    .toLocaleLowerCase()
    .replace(/[\s\-_/（）()·.]+/gu, '')
    .trim()
}

export function computeVisibleModelGroup(
  modelGroup: string | undefined,
  provider: { readonly providerId: string; readonly title: string },
  allModels: readonly { readonly group?: string | undefined }[],
): string | undefined {
  const trimmed = modelGroup?.trim()
  if (!trimmed) return undefined
  const distinctGroups = new Set<string>()
  for (const item of allModels) {
    const token = item.group ? normalizeGroupToken(item.group) : ''
    if (token) distinctGroups.add(token)
  }
  if (distinctGroups.size <= 1) return undefined
  const groupToken = normalizeGroupToken(trimmed)
  if (!groupToken) return undefined
  const titleToken = normalizeGroupToken(provider.title)
  const idToken = normalizeGroupToken(provider.providerId)
  if ((titleToken && titleToken.includes(groupToken)) || (idToken && idToken.includes(groupToken))) {
    return undefined
  }
  return trimmed
}

function ProviderCapabilityIcon({ badgeId }: { readonly badgeId: string }) {
  switch (badgeId) {
    case 'rt-codex':
      return <CodexBrandIcon />
    case 'rt-claude':
      return <ModelBrandIcon brand="claude" kind="provider" />
    case 'rt-agy':
      return <ModelBrandIcon brand="antigravity" kind="provider" />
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
  const hasCustomRaster = icon !== undefined && typeof icon !== 'string'
  const effectiveBrand = selectorBrand
    ?? (icon === undefined || icon === 'host:settings'
      ? inferProviderBrand({
        providerId,
        title,
        ...(baseUrl === undefined ? {} : { baseUrl }),
      })
      : undefined)
  const glyph = hasCustomRaster
    ? <HostBrandIcon icon={icon} />
    : effectiveBrand !== undefined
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

export function hasLiveProviderQuota(quota: QuotaEntry | undefined): boolean {
  return Boolean(quota && (quota.windows.length > 0 || quota.balance !== undefined))
}

export function ProviderMetaRow({
  providerId,
  sharedService,
  quota,
  locale,
}: {
  readonly providerId: string
  readonly sharedService: ModelServiceView | undefined
  readonly quota?: QuotaEntry | undefined
  readonly locale: string
}) {
  const badges = providerCapabilityBadges(providerId, sharedService, locale)
  const showQuota = hasLiveProviderQuota(quota)
  if (badges.length === 0 && !showQuota) return null
  const zh = locale.startsWith('zh')
  return (
    <span className="cxms-provider-meta-row">
      <ProviderCapabilityPills
        providerId={providerId}
        sharedService={sharedService}
        locale={locale}
      />
      {showQuota && quota
        ? (
          <span className="cxms-provider-quota-inline" data-provider-quota-inline={providerId}>
            <QuotaWindowChips
              windows={quota.windows}
              balance={quota.balance}
              ownerBrand={quotaEntryBrand(quota)}
              zh={zh}
            />
          </span>
        )
        : null}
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
  const copy = modelProviderCopy(locale)
  const label = copied ? copy.copiedModelId(modelId) : copy.copyModelId(modelId)
  return (
    <button
      type="button"
      className="cxms-row-action-btn cxms-copy-model-id"
      data-action="copy"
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

export function ModelRowStateBadges({
  isDefault,
  isPinned,
  isFavorite,
  isHidden,
  locale,
}: {
  readonly isDefault: boolean
  readonly isPinned: boolean
  readonly isFavorite: boolean
  readonly isHidden: boolean
  readonly locale: string
}) {
  const copy = modelProviderCopy(locale)
  return (
    <>
      {isDefault
        ? (
          <span className="cxms-pill" data-tone="accent" data-model-badge="default">
            {copy.defaultBadge}
          </span>
        )
        : null}
      {isPinned
        ? (
          <span
            className="cxms-state-badge"
            data-model-badge="pinned"
            role="img"
            title={copy.pinnedBadge}
            aria-label={copy.pinnedBadge}
          >
            <HostIcon token="host:pinned" surfaceToken="host:pinned" />
          </span>
        )
        : null}
      {isFavorite
        ? (
          <span
            className="cxms-state-badge"
            data-model-badge="favorite"
            role="img"
            title={copy.favoritedBadge}
            aria-label={copy.favoritedBadge}
          >
            <HostIcon token="favorite-active" />
          </span>
        )
        : null}
      {isHidden
        ? (
          <span className="cxms-pill" data-tone="muted" data-model-badge="hidden">
            {copy.hiddenBadge}
          </span>
        )
        : null}
    </>
  )
}

export function ModelRowActions({
  modelId,
  locale,
  className = 'cxms-model-actions',
  menuOpen = false,
  isDefault = false,
  isPinned = false,
  isFavorite = false,
  isHidden = false,
  showPreferenceActions = false,
  disabled = false,
  pinAriaLabel,
  onSetDefault,
  onTogglePin,
  onToggleFavorite,
  onToggleHide,
  extraActions,
}: {
  readonly modelId: string
  readonly locale: string
  readonly className?: string | undefined
  readonly menuOpen?: boolean | undefined
  readonly isDefault?: boolean | undefined
  readonly isPinned?: boolean | undefined
  readonly isFavorite?: boolean | undefined
  readonly isHidden?: boolean | undefined
  readonly showPreferenceActions?: boolean | undefined
  readonly disabled?: boolean | undefined
  readonly pinAriaLabel?: string | undefined
  readonly onSetDefault?: (() => void) | undefined
  readonly onTogglePin?: (() => void) | undefined
  readonly onToggleFavorite?: (() => void) | undefined
  readonly onToggleHide?: (() => void) | undefined
  readonly extraActions?: ReactNode | undefined
}) {
  const copy = modelProviderCopy(locale)
  const defaultTitle = isDefault ? copy.currentDefault : copy.setDefault
  const pinTitle = isPinned ? copy.unpinModel : copy.pinModel
  const favoriteTitle = isFavorite ? copy.unfavoriteModel : copy.favoriteModel
  const hideTitle = isHidden ? copy.unhideModel : copy.hideModel

  return (
    <div
      className={className}
      data-menu-open={menuOpen ? 'true' : undefined}
      onClick={event => event.stopPropagation()}
    >
      <CopyModelIdButton modelId={modelId} locale={locale} />
      {showPreferenceActions
        ? (
          <>
            <button
              type="button"
              className="cxms-row-action-btn"
              data-action="default"
              data-active={isDefault}
              aria-pressed={isDefault}
              aria-label={`${defaultTitle}: ${modelId}`}
              title={defaultTitle}
              disabled={disabled}
              onClick={event => {
                event.stopPropagation()
                onSetDefault?.()
              }}
            >
              <HostIcon token="status.success" state={isDefault ? 'active' : 'default'} />
            </button>
            <button
              type="button"
              className="cxms-row-action-btn"
              data-action="pin"
              data-active={isPinned}
              aria-pressed={isPinned}
              aria-label={pinAriaLabel ?? `${pinTitle}: ${modelId}`}
              title={pinTitle}
              disabled={disabled}
              onClick={event => {
                event.stopPropagation()
                onTogglePin?.()
              }}
            >
              <HostIcon
                token={isPinned ? 'host:pinned' : 'host:pin'}
                surfaceToken={isPinned ? 'host:pinned' : 'host:pin'}
              />
            </button>
            <button
              type="button"
              className="cxms-row-action-btn"
              data-action="favorite"
              data-active={isFavorite}
              aria-pressed={isFavorite}
              aria-label={`${favoriteTitle}: ${modelId}`}
              title={favoriteTitle}
              disabled={disabled}
              onClick={event => {
                event.stopPropagation()
                onToggleFavorite?.()
              }}
            >
              <HostIcon token={isFavorite ? 'favorite-active' : 'favorite'} />
            </button>
            <button
              type="button"
              className="cxms-row-action-btn"
              data-action="hide"
              data-active={isHidden}
              aria-pressed={isHidden}
              aria-label={`${hideTitle}: ${modelId}`}
              title={hideTitle}
              disabled={disabled}
              onClick={event => {
                event.stopPropagation()
                onToggleHide?.()
              }}
            >
              {isHidden ? <EyeIcon /> : <EyeOffIcon />}
            </button>
          </>
        )
        : null}
      {extraActions}
    </div>
  )
}

export function HiddenModelsToggle({
  hiddenCount,
  expanded,
  onToggle,
  locale,
}: {
  readonly hiddenCount: number
  readonly expanded: boolean
  readonly onToggle: () => void
  readonly locale: string
}) {
  if (hiddenCount <= 0) return null
  const copy = modelProviderCopy(locale)
  return (
    <div className="cxms-hidden-models-bar">
      <button
        type="button"
        className="cxms-hidden-models-toggle"
        data-action="toggle-hidden-models"
        aria-expanded={expanded}
        onClick={onToggle}
      >
        {expanded ? <EyeOffIcon /> : <EyeIcon />}
        <span>{expanded ? copy.hideHiddenModels : copy.showHiddenModels(hiddenCount)}</span>
      </button>
    </div>
  )
}

export function UnifiedProviderCard({
  provider,
  sharedService,
  modelsLabel,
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
  onOpenDetail,
  modelPreferences,
  searching = false,
  quota,
}: {
  readonly provider: ModelProviderSnapshot['providers'][number]
  readonly sharedService?: ModelServiceView | undefined
  readonly modelsLabel: string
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
  readonly onOpenDetail?: (() => void) | undefined
  readonly modelPreferences?: ProviderModelPreferencesHandle | undefined
  readonly searching?: boolean | undefined
  readonly quota?: QuotaEntry | undefined
}) {
  const [showHidden, setShowHidden] = useState(false)
  const copy = modelProviderCopy(locale)
  const title = sharedService?.displayName ?? provider.title
  const prefs = modelPreferences?.preferences
  const { visible: visibleModels, hidden: hiddenModels } = useMemo(
    () => partitionAndOrderModels(provider.models, model => model.id, prefs),
    [provider.models, prefs],
  )
  useEffect(() => {
    if (hiddenModels.length === 0 && showHidden) setShowHidden(false)
  }, [hiddenModels.length, showHidden])
  const allModelIds = useMemo(() => new Set(provider.models.map(model => model.id)), [provider.models])
  const effectiveDefaultModelId = resolveEffectiveDefaultModelId(provider.defaultModelId, prefs, allModelIds)
  const pinnedSet = useMemo(() => new Set(prefs?.pinnedModelIds ?? []), [prefs?.pinnedModelIds])
  const favoriteSet = useMemo(() => new Set(prefs?.favoriteModelIds ?? []), [prefs?.favoriteModelIds])
  const canExpand = provider.models.length > 0
  const effectiveExpanded = canExpand && expanded
  const rows = useProgressiveModelRows(visibleModels.length, resetKey)
  const contentId = `cxms-provider-${provider.providerId.replace(/[^a-zA-Z0-9_-]/g, '-')}`
  const displayCount = sourceModelCount > 0 ? sourceModelCount : provider.models.length
  const showCountBadge = canExpand && displayCount > 0
  const showHiddenEffective = hiddenModels.length > 0 && (showHidden || searching && visibleModels.length === 0)
  const showPreferenceActions = modelPreferences?.available === true
  const preferenceActionsDisabled = !modelPreferences?.canMutate || modelPreferences.saving

  const renderModelRow = (model: ModelProviderSnapshot['providers'][number]['models'][number], isHidden: boolean) => {
    const isDefault = effectiveDefaultModelId !== undefined && effectiveDefaultModelId === model.id
    const isPinned = pinnedSet.has(model.id)
    const isFavorite = favoriteSet.has(model.id)
    const showSlug = model.label.toLocaleLowerCase() !== model.id.toLocaleLowerCase()
    const visibleGroup = computeVisibleModelGroup(
      model.group,
      { providerId: provider.providerId, title },
      provider.models,
    )
    return (
      <li
        key={model.id}
        data-model-id={model.id}
        data-default={isDefault ? 'true' : undefined}
        data-pinned={isPinned ? 'true' : undefined}
        data-favorite={isFavorite ? 'true' : undefined}
        data-hidden={isHidden ? 'true' : undefined}
      >
        <span className="cxms-model-icon-box" aria-hidden="true">
          <ModelBrandIcon brand={model.selectorBrand ?? inferModelBrand(model.id, model.label)} kind="model" />
        </span>
        <span className="cxms-model-identity">
          <strong>{model.label}</strong>
        </span>
        <span className="cxms-model-meta">
          {showSlug ? <span className="cxms-model-slug">{model.id}</span> : null}
          <ModelRowStateBadges
            isDefault={isDefault}
            isPinned={isPinned}
            isFavorite={isFavorite}
            isHidden={isHidden}
            locale={locale}
          />
          {visibleGroup ? <small className="cxms-model-group">{visibleGroup}</small> : null}
        </span>
        <ModelRowActions
          modelId={model.id}
          locale={locale}
          className="cxms-model-actions"
          isDefault={isDefault}
          isPinned={isPinned}
          isFavorite={isFavorite}
          isHidden={isHidden}
          showPreferenceActions={showPreferenceActions}
          disabled={preferenceActionsDisabled}
          onSetDefault={() => {
            if (!isDefault || prefs?.defaultModelId !== model.id) {
              void modelPreferences?.setDefault(model.id)
            }
          }}
          onTogglePin={() => void modelPreferences?.togglePin(model.id)}
          onToggleFavorite={() => void modelPreferences?.toggleFavorite(model.id)}
          onToggleHide={() => void modelPreferences?.toggleHide(model.id)}
        />
      </li>
    )
  }

  const showPlanPill = hasLiveProviderQuota(quota) && Boolean(quota?.planLabel?.trim())
  const detailLabel = locale.startsWith('zh') ? `查看 ${title} 详情` : `Open ${title} details`
  const iconBadge = (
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
  )
  const trailing = (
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
  )

  return (
    <section
      className="cxmp-provider-detail cxms-provider cxms-card"
      data-catalog-binding={bindingState}
      data-expanded={effectiveExpanded}
      data-enabled={sharedService === undefined ? true : sharedService.enabled}
      {...(sharedService === undefined ? {} : { 'data-shared-model-service': sharedService.id })}
    >
      <header className="cxms-provider-header">
        {onOpenDetail
          ? (
            <>
              <button
                type="button"
                className="cxms-provider-toggle cxms-provider-toggle-backdrop"
                aria-expanded={effectiveExpanded}
                aria-controls={contentId}
                aria-label={`${title} · ${modelsLabel}`}
                disabled={!canExpand}
                onClick={() => onExpandedChange(!effectiveExpanded)}
              />
              <div className="cxms-provider-header-content">
                <button
                  type="button"
                  className="cxms-provider-detail-trigger cxms-provider-detail-avatar"
                  data-provider-detail-trigger="avatar"
                  aria-label={detailLabel}
                  title={detailLabel}
                  onClick={event => {
                    event.stopPropagation()
                    onOpenDetail()
                  }}
                >
                  {iconBadge}
                </button>
                <span className="cxms-provider-title-block">
                  <span className="cxms-provider-identity">
                    <button
                      type="button"
                      className="cxms-provider-detail-trigger cxms-provider-detail-title"
                      data-provider-detail-trigger="title"
                      title={detailLabel}
                      onClick={event => {
                        event.stopPropagation()
                        onOpenDetail()
                      }}
                    >
                      <strong>{title}</strong>
                    </button>
                    {title.toLocaleLowerCase() === provider.providerId.toLocaleLowerCase()
                      ? null
                      : <code>{provider.providerId}</code>}
                    {showPlanPill ? <span className="cxr-quota-plan-pill">{quota!.planLabel!.trim()}</span> : null}
                  </span>
                  <ProviderMetaRow
                    providerId={provider.providerId}
                    sharedService={sharedService}
                    quota={quota}
                    locale={locale}
                  />
                </span>
                {trailing}
              </div>
            </>
          )
          : (
            <button
              type="button"
              className="cxms-provider-toggle"
              aria-expanded={effectiveExpanded}
              aria-controls={contentId}
              disabled={!canExpand}
              onClick={() => onExpandedChange(!effectiveExpanded)}
            >
              {iconBadge}
              <span className="cxms-provider-title-block">
                <span className="cxms-provider-identity">
                  <strong>{title}</strong>
                  {title.toLocaleLowerCase() === provider.providerId.toLocaleLowerCase()
                    ? null
                    : <code>{provider.providerId}</code>}
                  {showPlanPill ? <span className="cxr-quota-plan-pill">{quota!.planLabel!.trim()}</span> : null}
                </span>
                <ProviderMetaRow
                  providerId={provider.providerId}
                  sharedService={sharedService}
                  quota={quota}
                  locale={locale}
                />
              </span>
              {trailing}
            </button>
          )}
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
        {visibleModels.length === 0 && hiddenModels.length > 0 && !showHiddenEffective
          ? <p className="cxms-hidden-empty">{copy.allModelsHidden}</p>
          : null}
        <ul
          className="cxms-model-list"
          aria-label={`${title} · ${modelsLabel}`}
          hidden={visibleModels.length === 0 && !showHiddenEffective}
        >
          {visibleModels.slice(0, rows.limit).map(model => renderModelRow(model, false))}
          {rows.sentinel ? <li ref={rows.sentinel} className="cxms-list-sentinel" aria-hidden="true" /> : null}
          {showHiddenEffective ? hiddenModels.map(model => renderModelRow(model, true)) : null}
        </ul>
        <HiddenModelsToggle
          hiddenCount={hiddenModels.length}
          expanded={showHiddenEffective}
          onToggle={() => setShowHidden(current => !current)}
          locale={locale}
        />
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
  const brand = service.selectorBrand ?? inferProviderBrand({
    providerId: service.id,
    baseUrl: service.baseUrl,
    title: service.displayName,
  })
  return {
    sourceModelCount: allIds.length,
    provider: {
      providerId: service.id,
      title: service.displayName,
      icon: service.icon ?? 'host:settings',
      providerFavorite: false,
      ...(brand === undefined ? {} : { selectorBrand: brand }),
      ...(allIds[0] === undefined ? {} : { defaultModelId: allIds[0] }),
      models: visibleIds.map(id => ({ id, label: id })),
    },
  }
}
