import { EmptyStateIllustration } from '../../../host-ui/EmptyStateIllustration.js'
import { useLayoutEffect, useRef, useState } from 'react'
import { Button, Checkbox, Switch } from 'tdesign-react'
import type {
  CatalogManagementCommand,
  CatalogManagementOperation,
  CatalogManagementView,
} from '../../../../model-catalog-management.js'
import type { ModelServiceView } from '../../../../model-service-contracts.js'
import { inferModelBrand } from '../../../../model-selector-branding.js'
import type { ModelCatalogClient } from '../../../model-catalog-client.js'
import type { HostModelProvider } from '../../../model-providers.js'
import { ModelBrandIcon } from '../../../host-ui/ModelBrandIcon.js'
import { IconButton } from '../../../host-ui/IconButton.js'
import { MoreMenu, type MoreMenuItem } from '../../../host-ui/MoreMenu.js'
import { managerCopy } from '../../../ui-copy.js'
import { ModelEditor } from './ModelEditor.js'
import { ConnectionEditor } from './ConnectionEditor.js'
import { ScriptEditor } from './ScriptEditor.js'
import { useProgressiveModelRows } from './model-service-list.js'
import type { ModelStartupState } from '../../../model-startup-store.js'
import {
  CopyModelIdButton,
  formatModelCountBadge,
  ProviderCapabilityPills,
  ProviderIconBadge,
} from './UnifiedProviderCards.js'

type Intent = Exclude<CatalogManagementCommand, { operation: 'createConnection' }> extends infer C
  ? C extends CatalogManagementCommand ? Omit<C, 'bindingRef' | 'scopeRevision' | 'expectedRevision'> : never
  : never
export type CatalogFilter = 'selectable' | 'blocked' | 'removed'
export const catalogQuery = (value: string) => value.normalize('NFKC').toLocaleLowerCase().trim()
export const catalogBindingMatches = (view: CatalogManagementView, query: string) =>
  catalogQuery(`${view.title} ${view.providerId} ${view.scopeLabel ?? ''}`).includes(query)
export const catalogMatchingRows = (view: CatalogManagementView, query: string, filters: ReadonlySet<CatalogFilter>) =>
  view.rows.filter(row =>
    (row as typeof row & { readonly compatibility?: string }).compatibility === 'supported'
    && (catalogBindingMatches(view, query) || catalogQuery(`${row.id} ${row.label}`).includes(query))
    && (filters.size === 0 || filters.has('selectable') && row.selectable || filters.has('blocked') && row.blocked
      || filters.has('removed') && !row.present)
  )
export const catalogTime = (value: number | undefined, locale: string): string =>
  value === undefined
    ? managerCopy(locale, 'catalog.never')
    : new Date(value).toLocaleString(locale)

export function CatalogBinding(
  {
    view,
    client,
    provider,
    sharedService,
    canMutateShared = false,
    editingLocked = false,
    onEditShared,
    onDeleteShared,
    locale,
    query,
    filters,
    connected,
    startupState,
    expanded,
    onExpandedChange,
    exportSelection,
    onShare,
    onShareProvider,
  }: {
    readonly view: CatalogManagementView
    readonly client: ModelCatalogClient
    readonly provider?: HostModelProvider | undefined
    readonly sharedService?: ModelServiceView | undefined
    readonly canMutateShared?: boolean | undefined
    readonly editingLocked?: boolean | undefined
    readonly onEditShared?: (() => void) | undefined
    readonly onDeleteShared?: (() => void) | undefined
    readonly locale: string
    readonly query: string
    readonly filters: ReadonlySet<CatalogFilter>
    readonly connected: boolean
    readonly startupState?: ModelStartupState | undefined
    readonly expanded?: boolean
    readonly onExpandedChange?: (open: boolean) => void
    readonly exportSelection?: {
      readonly selected: boolean
      readonly disabled: boolean
      readonly toggle: () => void
    }
    readonly onShare?: (id: string) => void | Promise<void>
    readonly onShareProvider?: () => void
  },
) {
  const t = (key: Parameters<typeof managerCopy>[1]) => managerCopy(locale, key)
  const root = useRef<HTMLElement>(null)
  const focused = useRef<HTMLElement | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<'conflict' | 'scopeChanged' | 'failed'>()
  const [editor, setEditor] = useState<'manual' | 'supplement' | 'connection' | 'script'>()
  const [confirmation, setConfirmation] = useState<
    { intent: Intent; copy: Parameters<typeof managerCopy>[1]; revision: string; scope: string }
  >()
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false)
  const [actionMenuOpen, setActionMenuOpen] = useState(false)
  const capabilityView = view
  const sourceCapabilities = capabilityView.sourceCapabilities ?? view.capabilities
  const preferenceCapabilities = capabilityView.preferenceCapabilities ?? view.capabilities
  const effectiveExpanded = expanded ?? true
  const changeExpanded = onExpandedChange ?? (() => {})
  const sourceAllowed = (operation: CatalogManagementOperation) =>
    connected && !busy && sourceCapabilities.includes(operation)
    && (operation !== 'refresh' || !provider?.startup
      || startupState?.connection === 'connected' && provider.startup.actions.retry.available)
  const preferenceAllowed = (operation: CatalogManagementOperation) =>
    connected && !busy && preferenceCapabilities.includes(operation)
  const scriptRunning = sourceCapabilities.includes('cancelScript')
  const scope = { bindingRef: view.bindingRef, scopeRevision: view.scopeRevision, expectedRevision: view.revision }
  const run = async (intent: Intent, expectedRevision = view.revision) => {
    setBusy(true)
    setError(undefined)
    const result = await client.command({ ...scope, ...intent, expectedRevision } as CatalogManagementCommand)
    setBusy(false)
    if (result.status !== 'applied' && result.status !== 'queued') {
      setError(result.code === 'scope-changed' ? 'scopeChanged' : result.status === 'conflict' ? 'conflict' : 'failed')
    }
    return result
  }
  const confirm = (intent: Intent, copy: Parameters<typeof managerCopy>[1]) => {
    setConfirmation({ intent, copy, revision: view.revision, scope: view.scopeRevision })
    setEditor(undefined)
    setError(undefined)
  }
  const items: MoreMenuItem[] = []
  const openEditor = (next: NonNullable<typeof editor>) => {
    setConfirmation(undefined)
    setEditor(next)
    setError(undefined)
  }
  const action = (
    id: CatalogManagementOperation,
    label: Parameters<typeof managerCopy>[1],
    icon: MoreMenuItem['icon'],
    select: () => void,
  ) => {
    const preferenceAction = id === 'resetOrder' || id === 'restoreBlocked'
    const capabilities = preferenceAction ? preferenceCapabilities : sourceCapabilities
    const allowed = preferenceAction ? preferenceAllowed : sourceAllowed
    if (capabilities.includes(id)) {
      items.push({ id, label: t(label), icon, disabled: !allowed(id), onSelect: select })
    }
  }
  action('editManual', 'catalog.editManual', 'edit', () => openEditor('manual'))
  action('editSupplement', 'catalog.editSupplement', 'edit', () => openEditor('supplement'))
  action('configureScript', 'catalog.configureScript', 'configuration', () => openEditor('script'))
  action(
    'convertToManual',
    'catalog.convert',
    'copy',
    () => confirm({ operation: 'convertToManual' }, 'catalog.convertConfirm'),
  )
  action(
    'setSource',
    'catalog.useAuto',
    'reload-plugin',
    () => confirm({ operation: 'setSource', source: 'auto' }, 'catalog.useAutoConfirm'),
  )
  action(
    'setMode',
    view.mode === 'augment' ? 'catalog.disableSupplement' : 'catalog.enableSupplement',
    'add',
    () => confirm({ operation: 'setMode', mode: view.mode === 'augment' ? 'only' : 'augment' }, 'catalog.modeConfirm'),
  )
  action(
    'resetOrder',
    'catalog.resetOrder',
    'reset-configuration',
    () => confirm({ operation: 'resetOrder' }, 'catalog.resetOrderConfirm'),
  )
  action(
    'restoreBlocked',
    'catalog.restoreBlocked',
    'enable-plugin',
    () => confirm({ operation: 'restoreBlocked' }, 'catalog.restoreBlockedConfirm'),
  )
  action('updateConnection', 'catalog.editConnection', 'configuration', () => openEditor('connection'))
  action(
    'requestCredentialReplacement',
    view.credentialState === 'unset' ? 'catalog.addCredential' : 'catalog.replaceCredential',
    'permissions',
    () =>
      confirm(
        { operation: 'requestCredentialReplacement' },
        view.credentialState === 'unset' ? 'catalog.addCredentialConfirm' : 'catalog.replaceConfirm',
      ),
  )
  if (
    onShareProvider && view.sourceKind !== 'plugin'
    && view.rows.some(row =>
      row.present && !row.provenance.some(value => value === 'script' || value === 'script-supplement')
    )
  ) {
    items.push({
      id: view.transferAvailable ? 'share-provider' : 'share-unavailable',
      label: view.transferAvailable
        ? locale.startsWith('zh') ? '分享' : 'Share'
        : locale.startsWith('zh')
        ? '此连接暂不可分享'
        : 'Cannot share this connection',
      icon: 'copy',
      disabled: !view.transferAvailable,
      onSelect: view.transferAvailable ? onShareProvider : () => {},
    })
  }
  const supportedRows = view.rows.filter(row =>
    exportSelection
      ? row.present && !row.provenance.some(value => value === 'script' || value === 'script-supplement')
      : (row as typeof row & { readonly compatibility?: string }).compatibility === 'supported'
  )
  const rows = exportSelection === undefined
    ? catalogMatchingRows(view, query, filters)
    : supportedRows.filter(row =>
      (catalogBindingMatches(view, query) || catalogQuery(`${row.id} ${row.label}`).includes(query))
      && (filters.size === 0 || filters.has('selectable') && row.selectable || filters.has('blocked') && row.blocked
        || filters.has('removed') && !row.present)
    )
  const canExpand = exportSelection === undefined && rows.length > 0
  const listExpanded = canExpand && effectiveExpanded
  const scriptUnavailable = view.sourceKind === 'script' && !sourceCapabilities.includes('runScript') && !scriptRunning
  const detailVisible = listExpanded || diagnosticsOpen || confirmation !== undefined || editor !== undefined
    || error !== undefined || !connected || scriptUnavailable
  const emptyLabel = view.activity !== 'idle'
    ? t('catalog.refreshing')
    : view.outcome === 'error'
    ? t('catalog.error')
    : view.sourceCount === 0
    ? t('catalog.noModels')
    : query !== ''
    ? t('catalog.noMatchingModels')
    : filters.has('selectable')
    ? t('catalog.noSelectableModels')
    : t('catalog.noMatchingModels')
  const progressive = useProgressiveModelRows(rows.length, `${query}:${[...filters].sort().join(',')}`)
  useLayoutEffect(() => {
    const previous = focused.current
    const document = root.current?.ownerDocument
    if (previous && !previous.isConnected && document && document.activeElement === document.body) {
      root.current?.querySelector<HTMLElement>('[data-catalog-list]')?.focus({ preventScroll: true })
      focused.current = null
    }
  })
  const sameConfirmation = confirmation?.revision === view.revision && confirmation.scope === view.scopeRevision
  const credentialBlocked = confirmation?.intent.operation === 'requestCredentialReplacement'
    && view.supplement.length > 0
  const displayTitle = sharedService?.displayName ?? provider?.title ?? view.title
  const idLabel = view.scopeLabel ?? view.providerId
  const bindingIdentity = (
    <>
      <ProviderIconBadge
        providerId={view.providerId}
        title={displayTitle}
        baseUrl={sharedService?.baseUrl}
        selectorBrand={provider?.selectorBrand}
        icon={provider?.icon}
        startup={provider?.startup}
        startupState={startupState}
        locale={locale}
      />
      <span className="cxms-provider-title-block">
        <span className="cxms-provider-identity">
          <strong>{displayTitle}</strong>
          {displayTitle.toLocaleLowerCase() === idLabel.toLocaleLowerCase() ? null : <code>{idLabel}</code>}
        </span>
        <ProviderCapabilityPills
          providerId={view.providerId}
          sharedService={sharedService}
          locale={locale}
        />
      </span>
      <span className="cxms-provider-trailing">
        <span className="cxms-model-count">
          {view.credentialState === 'unset'
            ? t('catalog.credentialRequired')
            : rows.length > 0
            ? formatModelCountBadge(view.sourceCount, t('catalog.sourceCount'), locale)
            : (
              <span className="cxms-model-empty">
                <EmptyStateIllustration family="model-services" compact search={query !== ''} />
                {emptyLabel}
              </span>
            )}
        </span>
        {exportSelection === undefined ? <span className="cxms-disclosure-mark" aria-hidden="true" /> : null}
      </span>
    </>
  )
  return (
    <section
      ref={root}
      className="cxmc-binding cxms-card"
      data-binding-ref={view.bindingRef}
      {...(sharedService === undefined ? {} : { 'data-shared-model-service': sharedService.id })}
      onFocusCapture={event => {
        focused.current = event.target as HTMLElement
      }}
      data-expanded={listExpanded}
    >
      <header className="cxmc-binding-header">
        {exportSelection
          ? (
            <div className="cxmc-binding-toggle cxmc-export-binding">
              <Checkbox
                className="cxmc-export-checkbox"
                aria-label={`${locale.startsWith('zh') ? '选择模型服务' : 'Select model service'}: ${view.title}`}
                checked={exportSelection.selected}
                disabled={exportSelection.disabled}
                onChange={exportSelection.toggle}
              />
              {bindingIdentity}
            </div>
          )
          : (
            <button
              type="button"
              className="cxmc-binding-toggle"
              aria-expanded={listExpanded}
              aria-controls={`cxmc-binding-${view.bindingRef.replace(/[^a-zA-Z0-9_-]/g, '-')}`}
              disabled={!canExpand}
              onClick={() => changeExpanded(!listExpanded)}
            >
              {bindingIdentity}
            </button>
          )}
        <div className="cxmc-binding-actions" data-menu-open={actionMenuOpen}>
          {exportSelection ? null : (
            <>
              {sharedService
                ? (
                  <div className="cxms-shared-actions">
                    <Button
                      tag="button"
                      size="small"
                      variant="text"
                      aria-label={`${t('catalog.sharedServiceEdit')} ${sharedService.displayName}`}
                      disabled={!canMutateShared || editingLocked}
                      onClick={() => onEditShared?.()}
                    >
                      {t('catalog.sharedServiceEditShort')}
                    </Button>
                    <Button
                      tag="button"
                      size="small"
                      variant="text"
                      theme="danger"
                      disabled={!canMutateShared || editingLocked}
                      onClick={() => onDeleteShared?.()}
                    >
                      {t('catalog.sharedServiceDelete')}
                    </Button>
                  </div>
                )
                : null}
              {view.sourceKind === 'auto' && sourceCapabilities.includes('setAutoPaused')
                ? (
                  <Switch
                    value={!view.autoPaused}
                    disabled={!sourceAllowed('setAutoPaused')}
                    aria-label={t(view.autoPaused ? 'catalog.resume' : 'catalog.pause')}
                    onChange={enabled => void run({ operation: 'setAutoPaused', paused: !enabled })}
                  />
                )
                : null}
              {sourceCapabilities.includes('runScript') || sourceCapabilities.includes('cancelScript')
                ? (
                  <IconButton
                    tag="button"
                    icon={scriptRunning ? 'console-pause' : 'console-resume'}
                    label={t(scriptRunning ? 'catalog.cancelScript' : 'catalog.runScript')}
                    disabled={!sourceAllowed(scriptRunning ? 'cancelScript' : 'runScript')}
                    onClick={() => void run({ operation: scriptRunning ? 'cancelScript' : 'runScript' })}
                  />
                )
                : null}
              {sourceCapabilities.includes('refresh')
                ? (
                  <IconButton
                    tag="button"
                    icon="reload-plugin"
                    label={`${t('catalog.refresh')}: ${view.title}`}
                    disabled={!sourceAllowed('refresh') || view.activity !== 'idle'}
                    aria-busy={view.activity !== 'idle'}
                    onClick={() => void run({ operation: 'refresh' })}
                  />
                )
                : null}
              <IconButton
                tag="button"
                icon="point-info"
                label={`${t('catalog.diagnostics')}: ${view.title}`}
                aria-expanded={diagnosticsOpen}
                onClick={() => {
                  setDiagnosticsOpen(!diagnosticsOpen)
                }}
              />
              {items.length > 0
                ? (
                  <MoreMenu
                    label={`${t('catalog.more')}: ${view.title}`}
                    items={items}
                    onOpenChange={setActionMenuOpen}
                  />
                )
                : null}
              {preferenceCapabilities.includes('setProviderFavorite')
                ? (
                  <IconButton
                    tag="button"
                    className="cxmc-provider-favorite"
                    icon={capabilityView.providerFavorite ? 'favorite-active' : 'favorite'}
                    label={`${
                      t(capabilityView.providerFavorite ? 'catalog.unfavoriteProvider' : 'catalog.favoriteProvider')
                    }: ${view.title}`}
                    aria-pressed={capabilityView.providerFavorite}
                    disabled={!preferenceAllowed('setProviderFavorite')}
                    onClick={() =>
                      void run({
                        operation: 'setProviderFavorite',
                        favorite: !capabilityView.providerFavorite,
                      })}
                  />
                )
                : null}
            </>
          )}
        </div>
      </header>
      <div
        id={`cxmc-binding-${view.bindingRef.replace(/[^a-zA-Z0-9_-]/g, '-')}`}
        className="cxms-card-body"
        hidden={exportSelection !== undefined || !detailVisible}
      >
        {scriptUnavailable
          ? <p className="cxmc-muted">{t('catalog.scriptUnavailable')}</p>
          : null}
        {!connected
          ? <p role="status">{t('catalog.unavailable')}</p>
          : error
          ? <p role="status">{t(`catalog.${error}`)}</p>
          : null}
        {diagnosticsOpen
          ? (
            <dl className="cxmc-diagnostics">
              <dt>{t('catalog.diagnostics')}</dt>
              <dd>
                <code>{view.diagnostics.code ?? view.outcome}</code>
              </dd>
              <dt>{t('catalog.scope')}</dt>
              <dd>{t(view.diagnostics.scopeConfirmed ? 'catalog.scope' : 'catalog.unconfirmed')}</dd>
              <dt>{t('catalog.source')}</dt>
              <dd>
                {t(
                  view.diagnostics.targetState === 'conflict'
                    ? 'catalog.targetConflict'
                    : `catalog.${view.diagnostics.targetState}`,
                )}
              </dd>
              <dt>{t('catalog.lastAttempt')}</dt>
              <dd>{catalogTime(view.diagnostics.lastAttemptAt, locale)}</dd>
              <dt>{t('catalog.retryAt')}</dt>
              <dd>{catalogTime(view.diagnostics.retryAt, locale)}</dd>
            </dl>
          )
          : null}
        {confirmation
          ? (
            <div className="cxmc-confirm" role="group" aria-label={t(confirmation.copy)}>
              <p>{t(confirmation.copy)}</p>
              {confirmation.intent.operation === 'convertToManual'
                ? (
                  <details>
                    <summary>{t('catalog.latest')}</summary>
                    <ul>
                      {view.rows.filter(row => row.present).map(row => (
                        <li key={row.id}>
                          <code>{row.id}</code>
                        </li>
                      ))}
                    </ul>
                  </details>
                )
                : null}
              {credentialBlocked ? <p role="status">{t('catalog.clearSupplementFirst')}</p> : null}
              {!sameConfirmation ? <p role="status">{t('catalog.conflict')}</p> : null}
              <div className="cxmc-editor-actions">
                <Button tag="button" variant="outline" disabled={busy} onClick={() => setConfirmation(undefined)}>
                  {t('catalog.cancel')}
                </Button>
                <Button
                  tag="button"
                  theme="primary"
                  disabled={busy || !sameConfirmation || credentialBlocked || !connected}
                  onClick={async () => {
                    const result = await run(confirmation.intent, confirmation.revision)
                    if (result.status === 'applied' || result.status === 'queued') setConfirmation(undefined)
                  }}
                >
                  {t('catalog.confirm')}
                </Button>
              </div>
            </div>
          )
          : null}
        {editor === 'script'
          ? (
            <ScriptEditor
              view={view}
              locale={locale}
              close={() => setEditor(undefined)}
              save={(config, mode, revision) => run({ operation: 'configureScript', config, mode }, revision)}
            />
          )
          : editor === 'connection'
          ? (
            <ConnectionEditor
              view={view}
              locale={locale}
              close={() => setEditor(undefined)}
              save={(settings, revision) => run({ operation: 'updateConnection', settings }, revision)}
            />
          )
          : editor
          ? (
            <ModelEditor
              key={editor}
              view={view}
              locale={locale}
              mode={editor}
              close={() => setEditor(undefined)}
              save={(models, revision) =>
                run({ operation: editor === 'manual' ? 'editManual' : 'editSupplement', models }, revision)}
            />
          )
          : null}
        <ul
          className="cxmc-models"
          data-catalog-list="true"
          tabIndex={-1}
          aria-label={view.title}
          hidden={!listExpanded}
        >
          {rows.slice(0, progressive.limit).map(row => {
            const resolvedLabel = provider?.models.find(model => model.id === row.id)?.label ?? row.label
            const showSlug = resolvedLabel.toLocaleLowerCase() !== row.id.toLocaleLowerCase()
            const isDefault = provider?.defaultModelId !== undefined && provider.defaultModelId === row.id
            return (
              <li key={row.id} data-model-id={row.id} data-present={row.present}>
                <span className="cxms-model-icon-box" aria-hidden="true">
                  <ModelBrandIcon
                    brand={provider?.models.find(model => model.id === row.id)?.selectorBrand
                      ?? inferModelBrand(row.id, row.label)}
                    kind="model"
                  />
                </span>
                <div className="cxms-model-identity">
                  <strong>{resolvedLabel}</strong>
                  <small>
                    {row.provenance.map(source =>
                      t(
                        source === 'manual-supplement'
                          ? 'catalog.supplement'
                          : source === 'script-supplement'
                          ? 'catalog.scriptSupplement'
                          : `catalog.${source}`,
                      )
                    ).join(' + ')}
                  </small>
                  {row.notListed ? <small>{t('catalog.notListed')}</small> : null}
                </div>
                <div className="cxmc-row-state">
                  {showSlug ? <span className="cxms-model-slug">{row.id}</span> : null}
                  {isDefault
                    ? (
                      <span className="cxms-pill" data-tone="accent">
                        {locale.startsWith('zh') ? '默认' : 'Default'}
                      </span>
                    )
                    : null}
                  {row.pinned
                    ? (
                      <span className="cxms-pill" data-tone="source">
                        {locale.startsWith('zh') ? '已置顶' : 'Pinned'}
                      </span>
                    )
                    : null}
                  {row.blocked ? <span className="cxms-pill" data-tone="warning">{t('catalog.blocked')}</span> : null}
                  {!row.present ? <span className="cxms-pill" data-tone="muted">{t('catalog.removed')}</span> : null}
                  {row.present && !row.selectable && !row.blocked
                    ? <span className="cxms-pill" data-tone="muted">{t('catalog.unavailable')}</span>
                    : null}
                </div>
                <div className="cxmc-row-actions">
                  <CopyModelIdButton modelId={row.id} locale={locale} />
                  {onShare && view.sourceKind !== 'plugin' && view.transferAvailable && row.present
                      && !row.provenance.some(value => value === 'script' || value === 'script-supplement')
                    ? (
                      <MoreMenu
                        label={`${locale.startsWith('zh') ? '更多' : 'More'}: ${row.label}`}
                        items={[{
                          id: 'share-model',
                          label: locale.startsWith('zh') ? '分享模型配置' : 'Share model configuration',
                          icon: 'copy',
                          onSelect: () => void onShare(row.id),
                        }]}
                      />
                    )
                    : null}
                  <IconButton
                    tag="button"
                    icon={row.pinned ? 'favorite-active' : 'favorite'}
                    label={`${t(row.pinned ? 'catalog.unpin' : 'catalog.pin')}: ${row.id}`}
                    aria-pressed={row.pinned}
                    disabled={!preferenceAllowed('setOverlay')}
                    onClick={() => void run({ operation: 'setOverlay', modelId: row.id, pinned: !row.pinned })}
                  />
                  <IconButton
                    tag="button"
                    icon={row.blocked ? 'enable-plugin' : 'disable-plugin'}
                    label={`${t(row.blocked ? 'catalog.unblock' : 'catalog.block')}: ${row.id}`}
                    aria-pressed={row.blocked}
                    disabled={!preferenceAllowed('setOverlay')}
                    onClick={() => void run({ operation: 'setOverlay', modelId: row.id, blocked: !row.blocked })}
                  />
                </div>
              </li>
            )
          })}
          {progressive.sentinel
            ? <li ref={progressive.sentinel} className="cxms-list-sentinel" aria-hidden="true" />
            : null}
        </ul>
      </div>
    </section>
  )
}
