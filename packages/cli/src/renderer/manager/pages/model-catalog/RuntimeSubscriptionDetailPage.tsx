import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  QuotaEntry,
  QuotaHistoryPoint,
  QuotaWindow,
  RuntimeProfileLoginJob,
  RuntimeProfileSummary,
} from '../../../../quota/types.js'
import { inferModelBrand, type ModelBrandChoice } from '../../../../model-selector-branding.js'
import type { HostModelProvider } from '../../../model-providers.js'
import { EmptyState } from '../../../host-ui/EmptyState.js'
import { HostIcon } from '../../../host-ui/HostIcon.js'
import { IconButton } from '../../../host-ui/IconButton.js'
import { ModelBrandIcon } from '../../../host-ui/ModelBrandIcon.js'
import { ManagerBrowseSearch } from '../../components/ManagerBrowseSearch.js'
import { QuotaHistoryChart } from '../../components/QuotaHistoryChart.js'
import { QuotaWindowChips } from '../../components/QuotaWindowChips.js'
import { CopyModelIdButton } from './UnifiedProviderCards.js'
import {
  clampBarWidth,
  computeWindowBurnProjection,
  formatDurationShort,
  formatQuotaBalanceCompact,
  formatQuotaEntrySubtitle,
  formatQuotaReset,
  formatRuntimeCardTitle,
  formatTimestampCompact,
  quotaErrorNote,
  quotaPaceLabel,
  quotaRemainingTone,
  quotaRuntimeBrand,
  quotaSourceLabel,
  quotaStatusTone,
} from '../../components/quota-format.js'
import { useManagerPermissions } from '../../model/rbac-client.js'
import { ModelServiceDevicesTab } from './ModelServiceDevicesTab.js'
import { useMeshModelServices } from './useMeshModelServices.js'

function WindowProjectionCard({
  win,
  displayName,
  zh,
}: {
  readonly win: QuotaWindow
  readonly displayName: string
  readonly zh: boolean
}) {
  const projection = computeWindowBurnProjection(win)
  const resetText = formatQuotaReset(win.resetAt, zh)
  const remPct = Math.max(0, Math.min(100, Math.round(win.remainingPercent)))
  const usedPct = Math.max(0, Math.min(100, Math.round(win.usedPercent)))
  const tone = quotaRemainingTone(win.remainingPercent)
  const isIdle = win.usedPercent <= 0 && !win.resetAt && !projection

  const burnRateLabel = projection?.burnRatePerHour !== undefined
    ? projection.windowSeconds >= 86_400
      ? `${(projection.burnRatePerDay ?? 0).toFixed(1)}% / ${zh ? '天' : 'd'}`
      : `${projection.burnRatePerHour.toFixed(1)}% / ${zh ? '小时' : 'h'}`
    : '—'
  const paceValue = projection
    ? projection.paceRatio !== undefined
      ? `${quotaPaceLabel(projection.paceTone, zh)} (${projection.paceRatio.toFixed(2)}×)`
      : quotaPaceLabel(projection.paceTone, zh)
    : '—'
  const exhaustionText = (() => {
    if (!projection) return '—'
    if (projection.paceTone === 'exhausted') return zh ? '已耗尽' : 'Exhausted'
    if (projection.estimatedExhaustionSeconds === undefined) return zh ? '不会耗尽' : 'Won’t exhaust'
    if (projection.estimatedExhaustionSeconds >= projection.remainingSeconds) {
      return zh ? '重置前充足' : 'Lasts past reset'
    }
    return zh
      ? `约 ${formatDurationShort(projection.estimatedExhaustionSeconds, true)}后`
      : `~${formatDurationShort(projection.estimatedExhaustionSeconds, false)}`
  })()

  return (
    <div
      className="cxq-window-card"
      data-detail-window-id={win.id}
      data-window-state={isIdle ? 'idle' : 'active'}
    >
      <div className="cxq-window-head">
        <span className="cxms-sub-name">{win.label}</span>
        <span className="cxq-window-pct-group">
          <span className="cxq-window-remaining" data-tone={tone}>
            {zh ? `剩余 ${remPct}%` : `${remPct}% left`}
          </span>
          <span className="cxq-window-used">
            {zh ? `已用 ${usedPct}%` : `${usedPct}% used`}
          </span>
        </span>
      </div>
      <div
        className="cxr-quota-bar cxr-quota-bar--pace"
        role="progressbar"
        aria-label={`${displayName} ${win.label}`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(clampBarWidth(win.remainingPercent))}
      >
        <span
          className="cxr-quota-bar-fill"
          data-tone={tone}
          style={{ width: `${clampBarWidth(win.remainingPercent)}%` }}
        />
        {projection
          ? (
            <span
              className="cxr-quota-pace-marker"
              style={{ left: `${clampBarWidth(100 - projection.elapsedPercent)}%` }}
              title={zh
                ? `理想剩余参考 ${Math.round(100 - projection.elapsedPercent)}%`
                : `Target remaining pace ${Math.round(100 - projection.elapsedPercent)}%`}
              aria-hidden="true"
            />
          )
          : null}
      </div>
      {isIdle
        ? (
          <p className="cxq-window-idle-note" data-window-idle="true">
            {zh ? '尚无消耗记录' : 'No usage yet'}
          </p>
        )
        : (
          <>
            {projection
              ? (
                <div className="cxq-pace-legend">
                  <span>
                    {zh
                      ? `竖线：时间剩余 ${Math.round(100 - projection.elapsedPercent)}%`
                      : `Marker: ${Math.round(100 - projection.elapsedPercent)}% time left`}
                  </span>
                  {projection.projectedAtResetPercent !== undefined && projection.paceTone !== 'exhausted'
                    ? (
                      <span>
                        {zh
                          ? `预计重置时剩余 ${Math.max(0, Math.round(100 - projection.projectedAtResetPercent))}%`
                          : `Projected left at reset ${
                            Math.max(0, Math.round(100 - projection.projectedAtResetPercent))
                          }%`}
                      </span>
                    )
                    : null}
                </div>
              )
              : null}
            <dl className="cxq-kpi-grid">
              <div className="cxq-kpi-item">
                <dt>{zh ? '当前速率' : 'Burn rate'}</dt>
                <dd>{burnRateLabel}</dd>
              </div>
              <div className="cxq-kpi-item">
                <dt>{zh ? '消耗节奏' : 'Pace'}</dt>
                <dd>{paceValue}</dd>
              </div>
              <div className="cxq-kpi-item">
                <dt>{zh ? '耗尽预估' : 'Exhaustion ETA'}</dt>
                <dd>{exhaustionText}</dd>
              </div>
              <div className="cxq-kpi-item">
                <dt>{zh ? '距离重置' : 'Time to reset'}</dt>
                <dd>{resetText ?? '—'}</dd>
              </div>
            </dl>
          </>
        )}
    </div>
  )
}

export interface RuntimeSubscriptionModelItem {
  readonly id: string
  readonly label: string
  readonly selectorBrand?: ModelBrandChoice
  readonly group?: string
}

const RUNTIME_PROVIDER_IDS: Readonly<Record<string, readonly string[]>> = {
  codex: ['openai', 'codex'],
  agy: ['agy-local', 'agy'],
  'claude-code': ['claude-code-local', 'claude-code'],
  aiden: ['aiden', 'acp-aiden'],
  dsh: ['dsh', 'acp-dsh'],
}

export function resolveRuntimeSubscriptionModels(
  runtime: string,
  providers: readonly HostModelProvider[],
): { readonly models: readonly RuntimeSubscriptionModelItem[]; readonly defaultModelId?: string } {
  const candidates = RUNTIME_PROVIDER_IDS[runtime] ?? [runtime]
  const matched = candidates
    .map(id => providers.find(provider => provider.providerId === id))
    .find((provider): provider is HostModelProvider => provider !== undefined)
  if (!matched) return { models: [] }
  return {
    models: matched.models.map(item => ({
      id: item.id,
      label: item.label,
      ...(item.selectorBrand ? { selectorBrand: item.selectorBrand } : {}),
      ...(item.group ? { group: item.group } : {}),
    })),
    ...(matched.defaultModelId ? { defaultModelId: matched.defaultModelId } : {}),
  }
}

export function RuntimeSubscriptionDetailPage({
  profile: initialProfile,
  groupedProfiles: initialGroupedProfiles,
  models = [],
  defaultModelId,
  locale,
  onBack,
  onDeleted,
  onMutated,
  onHeaderActionsChange,
  showHeaderBar = false,
}: {
  readonly profile: RuntimeProfileSummary
  readonly groupedProfiles?: readonly RuntimeProfileSummary[]
  readonly models?: readonly RuntimeSubscriptionModelItem[]
  readonly defaultModelId?: string
  readonly locale: string
  readonly onBack: () => void
  readonly onDeleted: () => void
  readonly onMutated: () => void
  readonly onHeaderActionsChange?: ((actions: ReactNode) => void) | undefined
  readonly showHeaderBar?: boolean
}) {
  const zh = locale.toLowerCase().startsWith('zh')
  const pageRef = useRef<HTMLElement>(null)
  const policy = useManagerPermissions(pageRef.current?.ownerDocument.defaultView)
  const canManage = policy.can('host.models.manage')

  const [profile, setProfile] = useState<RuntimeProfileSummary>(initialProfile)
  const [groupProfiles, setGroupProfiles] = useState<readonly RuntimeProfileSummary[]>(
    initialGroupedProfiles ?? [initialProfile],
  )
  const [history, setHistory] = useState<readonly QuotaHistoryPoint[]>([])
  const [refreshing, setRefreshing] = useState(false)
  const [busyKey, setBusyKey] = useState<string | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [loginJobs, setLoginJobs] = useState<Readonly<Record<string, RuntimeProfileLoginJob>>>({})
  const [activeTab, setActiveTab] = useState<'usage' | 'models' | 'profiles' | 'devices'>('usage')
  const meshServices = useMeshModelServices({ view: typeof window !== 'undefined' ? window : null })
  const deviceSummary = meshServices.getServiceSummary(profile.runtime)
  const [modelQuery, setModelQuery] = useState('')

  const initialGroupKey = (initialGroupedProfiles ?? [initialProfile]).map(p => `${p.runtime}:${p.id}`).join(',')
  useEffect(() => {
    setProfile(initialProfile)
    setGroupProfiles(
      initialGroupedProfiles && initialGroupedProfiles.length > 0
        ? initialGroupedProfiles
        : [initialProfile],
    )
  }, [initialProfile.runtime, initialProfile.id, initialGroupKey])

  const entryId = profile.quota?.id ?? `runtime:${profile.runtime}:${profile.id}`
  const quota: QuotaEntry | undefined = profile.quota
  const getFetch = () => {
    const view = pageRef.current?.ownerDocument.defaultView ?? (typeof window !== 'undefined' ? window : null)
    return view?.fetch ?? (typeof fetch === 'function' ? fetch : undefined)
  }

  const loadHistory = useCallback(async () => {
    const fetchFn = getFetch()
    if (!fetchFn) return
    try {
      const res = await fetchFn(`/api/quotas/history?entryId=${encodeURIComponent(entryId)}`, {
        credentials: 'same-origin',
      })
      if (!res.ok) return
      const payload = await res.json() as { readonly points?: readonly QuotaHistoryPoint[] }
      if (Array.isArray(payload.points)) setHistory(payload.points)
    } catch {
      // Ignore history fetch errors.
    }
  }, [entryId])

  const refreshProfile = useCallback(async (forceRefresh = true) => {
    const fetchFn = getFetch()
    if (!fetchFn) return
    setRefreshing(true)
    setError(undefined)
    try {
      if (forceRefresh) {
        await fetchFn('/api/quotas?refresh=1', { credentials: 'same-origin' }).catch(() => undefined)
      }
      const res = await fetchFn('/api/runtime-profiles', { credentials: 'same-origin' })
      if (res.ok) {
        const data = await res.json() as { readonly profiles?: readonly RuntimeProfileSummary[] }
        if (Array.isArray(data.profiles)) {
          const matched = data.profiles.find(p => p.runtime === profile.runtime && p.id === profile.id)
          if (matched) setProfile(matched)
          setGroupProfiles(current =>
            current.map(item => data.profiles!.find(p => p.runtime === item.runtime && p.id === item.id) ?? item)
          )
        }
      }
      await loadHistory()
    } catch {
      setError(zh ? '刷新失败，请稍后重试' : 'Refresh failed')
    } finally {
      setRefreshing(false)
    }
  }, [loadHistory, profile.id, profile.runtime, zh])

  useEffect(() => {
    void loadHistory()
    const win = getFetch() ? (typeof window !== 'undefined' ? window : null) : null
    const doc = win?.document ?? (typeof document !== 'undefined' ? document : null)
    if (!win || !doc) return
    const onFocus = () => void refreshProfile(false)
    const onVisibility = () => {
      if (doc.visibilityState === 'visible') void refreshProfile(false)
    }
    win.addEventListener('focus', onFocus)
    doc.addEventListener('visibilitychange', onVisibility)
    return () => {
      win.removeEventListener('focus', onFocus)
      doc.removeEventListener('visibilitychange', onVisibility)
    }
  }, [loadHistory, refreshProfile])

  useEffect(() => {
    const active = Object.values(loginJobs).filter(
      job => job.state === 'starting' || job.state === 'awaiting-user',
    )
    if (active.length === 0) return
    const timer = setInterval(() => {
      const fetchFn = getFetch()
      if (!fetchFn) return
      for (const job of active) {
        void (async () => {
          try {
            const res = await fetchFn(
              `/api/runtime-profiles/${encodeURIComponent(job.runtime)}/${encodeURIComponent(job.profileId)}/login`,
              { credentials: 'same-origin' },
            )
            if (!res.ok) return
            const payload = await res.json() as { readonly job?: RuntimeProfileLoginJob }
            if (!payload.job) return
            const nextJob = payload.job
            setLoginJobs(current => ({ ...current, [`${nextJob.runtime}:${nextJob.profileId}`]: nextJob }))
            if (nextJob.state === 'succeeded') {
              await refreshProfile(true)
              onMutated()
            }
          } catch {
            // Retry next poll.
          }
        })()
      }
    }, 2_000)
    return () => clearInterval(timer)
  }, [loginJobs, onMutated, refreshProfile])

  const handleSetDefault = useCallback(async (target: RuntimeProfileSummary) => {
    const fetchFn = getFetch()
    if (!fetchFn) return
    const key = `${target.runtime}:${target.id}`
    setBusyKey(key)
    setError(undefined)
    try {
      const res = await fetchFn(
        `/api/runtime-profiles/${encodeURIComponent(target.runtime)}/${encodeURIComponent(target.id)}/default`,
        { method: 'POST', credentials: 'same-origin' },
      )
      if (!res.ok) {
        setError(zh ? `设为默认失败 (HTTP ${res.status})` : `Failed to set default (HTTP ${res.status})`)
        return
      }
      await refreshProfile(false)
      onMutated()
    } finally {
      setBusyKey(undefined)
    }
  }, [onMutated, refreshProfile, zh])

  const handleStartLogin = useCallback(async (target: RuntimeProfileSummary) => {
    const fetchFn = getFetch()
    if (!fetchFn) return
    const key = `${target.runtime}:${target.id}`
    setBusyKey(key)
    setError(undefined)
    try {
      const res = await fetchFn(
        `/api/runtime-profiles/${encodeURIComponent(target.runtime)}/${encodeURIComponent(target.id)}/login`,
        { method: 'POST', credentials: 'same-origin' },
      )
      const payload = await res.json().catch(() => ({})) as {
        readonly job?: RuntimeProfileLoginJob
        readonly message?: string
        readonly error?: string
      }
      if (!res.ok) {
        setError(payload.message ?? payload.error ?? `HTTP ${res.status}`)
        return
      }
      if (payload.job) {
        setLoginJobs(current => ({ ...current, [key]: payload.job! }))
      }
    } finally {
      setBusyKey(undefined)
    }
  }, [])

  const handleDelete = useCallback(async (target: RuntimeProfileSummary) => {
    const fetchFn = getFetch()
    if (!fetchFn) return
    const key = `${target.runtime}:${target.id}`
    setBusyKey(key)
    setError(undefined)
    try {
      const res = await fetchFn(
        `/api/runtime-profiles/${encodeURIComponent(target.runtime)}/${encodeURIComponent(target.id)}`,
        { method: 'DELETE', credentials: 'same-origin' },
      )
      if (!res.ok) {
        setError(zh ? `删除账号失败 (HTTP ${res.status})` : `Failed to delete profile (HTTP ${res.status})`)
        return
      }
      if (target.id === profile.id || groupProfiles.length <= 1) {
        onDeleted()
        return
      }
      setGroupProfiles(current => current.filter(item => item.id !== target.id))
      onMutated()
    } finally {
      setBusyKey(undefined)
    }
  }, [groupProfiles.length, onDeleted, onMutated, profile.id, zh])

  const primaryKey = `${profile.runtime}:${profile.id}`
  const primaryJob = loginJobs[primaryKey]
  const canSetDefault = canManage && profile.runtime === 'codex' && !profile.isDefault
  const canLogin = canManage && profile.runtime === 'codex'
  const canDelete = canManage && profile.runtime === 'codex' && profile.id !== 'default' && !profile.isDefault
  const busyPrimary = busyKey === primaryKey

  const actionsRef = useRef({
    profile,
    handleStartLogin,
    handleSetDefault,
    handleDelete,
    refreshProfile,
  })
  actionsRef.current = {
    profile,
    handleStartLogin,
    handleSetDefault,
    handleDelete,
    refreshProfile,
  }

  // Push pure 32x32 icon-only actions into the top-right Host ManagerHeader!
  const headerActions = useMemo<ReactNode>(
    () => (
      <>
        {canLogin
          ? (
            <IconButton
              tag="button"
              icon="permissions"
              label={zh ? '登录账号' : 'Sign in'}
              disabled={busyPrimary || primaryJob?.state === 'starting' || primaryJob?.state === 'awaiting-user'}
              data-detail-header-login="true"
              onClick={() => void actionsRef.current.handleStartLogin(actionsRef.current.profile)}
            />
          )
          : null}
        {canSetDefault
          ? (
            <IconButton
              tag="button"
              icon="enable-plugin"
              label={zh ? '设为默认' : 'Set default'}
              disabled={busyPrimary}
              data-detail-header-default="true"
              onClick={() => void actionsRef.current.handleSetDefault(actionsRef.current.profile)}
            />
          )
          : null}
        {quota?.dashboardUrl
          ? (
            <IconButton
              tag="a"
              href={quota.dashboardUrl}
              target="_blank"
              rel="noopener noreferrer"
              icon="external-link"
              label={zh ? '官方控制台' : 'Open console'}
              data-detail-header-console="true"
            />
          )
          : null}
        {canDelete
          ? (
            <IconButton
              tag="button"
              icon="delete"
              theme="danger"
              label={zh ? `删除 ${profile.displayName}` : `Delete ${profile.displayName}`}
              disabled={busyPrimary}
              data-detail-header-delete="true"
              onClick={() => void actionsRef.current.handleDelete(actionsRef.current.profile)}
            />
          )
          : null}
      </>
    ),
    [
      busyPrimary,
      canDelete,
      canLogin,
      canSetDefault,
      primaryJob?.state,
      profile.displayName,
      quota?.dashboardUrl,
      refreshing,
      zh,
    ],
  )

  useEffect(() => {
    onHeaderActionsChange?.(headerActions)
  }, [headerActions, onHeaderActionsChange])

  useEffect(() => {
    if (!onHeaderActionsChange) return
    return () => onHeaderActionsChange(undefined)
  }, [onHeaderActionsChange])

  const effectiveStatus = quota?.status ?? (profile.authStatus === 'authenticated' ? 'ok' : 'unauthenticated')
  const tone = quotaStatusTone(effectiveStatus)
  const title = formatRuntimeCardTitle(profile)
  const subtitle = formatQuotaEntrySubtitle(
    {
      ...(profile.accountLabel ? { accountLabel: profile.accountLabel } : {}),
      status: effectiveStatus,
      authStatus: profile.authStatus,
    },
    zh,
  )
  const details = quota?.details
  const hasCapacityDetails = Boolean(
    quota?.balance
      || details?.approxLocalMessages
      || details?.approxCloudMessages
      || details?.resetCreditsAvailable !== undefined
      || details?.renewalAt,
  )
  const note = quota ? quotaErrorNote(quota, zh) : undefined
  const windowCount = quota?.windows.length ?? 0
  const hasAssociatedProfiles = profile.runtime === 'codex' && groupProfiles.length > 0
  const pairWindowWithCapacity = windowCount <= 1 && hasCapacityDetails
  const pairWindowWithProfiles = windowCount <= 1 && !hasCapacityDetails && hasAssociatedProfiles
  const pairCapacityWithProfiles = windowCount > 1 && hasCapacityDetails && hasAssociatedProfiles

  const filteredModels = useMemo(() => {
    const q = modelQuery.trim().toLocaleLowerCase()
    return q ? models.filter(m => `${m.id} ${m.label}`.toLocaleLowerCase().includes(q)) : models
  }, [modelQuery, models])

  const detailTabs: readonly {
    readonly id: 'usage' | 'models' | 'profiles' | 'devices'
    readonly label: string
    readonly count?: number
  }[] = [
    { id: 'usage', label: zh ? '消耗与额度' : 'Usage & Quota' },
    { id: 'models', label: zh ? '模型列表' : 'Models', ...(models.length > 0 ? { count: models.length } : {}) },
    ...(hasAssociatedProfiles
      ? [{ id: 'profiles' as const, label: zh ? '关联配置' : 'Profiles', count: groupProfiles.length }]
      : []),
    {
      id: 'devices',
      label: zh ? '设备' : 'Devices',
      ...(deviceSummary && deviceSummary.devices.length > 0 ? { count: deviceSummary.devices.length } : {}),
    },
  ]
  const resolvedTab = activeTab === 'profiles' && !hasAssociatedProfiles ? 'usage' : activeTab

  const windowsCard = (
    <div className="cxq-detail-card" data-detail-section="windows">
      <h3 className="cxq-section-title">{zh ? '配额窗口与消耗节奏' : 'Quota windows & burn projection'}</h3>
      {quota && quota.windows.length > 0
        ? (
          <div
            className="cxq-windows-grid"
            data-window-count={windowCount}
            data-windows-layout={windowCount > 1 ? 'multi' : 'single'}
          >
            {quota.windows.map(win => <WindowProjectionCard key={win.id} win={win} displayName={title} zh={zh} />)}
          </div>
        )
        : <p className="cxr-quota-note">{zh ? '暂无可用配额窗口数据' : 'No quota windows available'}</p>}
    </div>
  )

  const capacityCard = hasCapacityDetails
    ? (
      <div className="cxq-detail-card" data-detail-section="capacity">
        <h3 className="cxq-section-title">{zh ? '积分与容量预估' : 'Credits & capacity'}</h3>
        <dl className="cxmsd-quota-balance-grid">
          {quota?.balance
            ? (
              <div className="cxmsd-quota-balance-item">
                <dt>{quota.balance.label ?? (zh ? '余额' : 'Balance')}</dt>
                <dd>{formatQuotaBalanceCompact(quota.balance)}</dd>
              </div>
            )
            : null}
          {details?.approxLocalMessages
            ? (
              <div className="cxmsd-quota-balance-item">
                <dt>{zh ? '预计本地消息数' : 'Approx. local messages'}</dt>
                <dd>{details.approxLocalMessages[0]}–{details.approxLocalMessages[1]}</dd>
              </div>
            )
            : null}
          {details?.approxCloudMessages
            ? (
              <div className="cxmsd-quota-balance-item">
                <dt>{zh ? '预计云端消息数' : 'Approx. cloud messages'}</dt>
                <dd>{details.approxCloudMessages[0]}–{details.approxCloudMessages[1]}</dd>
              </div>
            )
            : null}
          {details?.resetCreditsAvailable !== undefined
            ? (
              <div className="cxmsd-quota-balance-item">
                <dt>{zh ? '可用重置卡' : 'Reset credits'}</dt>
                <dd>{details.resetCreditsAvailable}</dd>
              </div>
            )
            : null}
          {details?.renewalAt
            ? (
              <div className="cxmsd-quota-balance-item">
                <dt>{zh ? '续期时间' : 'Renews at'}</dt>
                <dd>{formatTimestampCompact(details.renewalAt, locale)}</dd>
              </div>
            )
            : null}
        </dl>
      </div>
    )
    : null

  const associatedProfilesCard = hasAssociatedProfiles
    ? (
      <div className="cxq-detail-card" data-associated-profiles="true" data-detail-section="profiles">
        <h3 className="cxq-section-title">{zh ? '关联配置 (Profiles)' : 'Associated profiles'}</h3>
        <div className="cxq-profiles-list">
          {groupProfiles.map(item => {
            const itemKey = `${item.runtime}:${item.id}`
            const itemBusy = busyKey === itemKey
            const itemJob = loginJobs[itemKey]
            const itemCanDefault = canManage && !item.isDefault
            const itemCanDelete = canManage && item.id !== 'default' && !item.isDefault
            return (
              <div key={itemKey} className="cxq-profile-item" data-associated-profile-id={item.id}>
                <div className="cxq-profile-item-info">
                  <div className="cxms-sub-title-row">
                    <span className="cxms-sub-name">{item.displayName}</span>
                    {item.isDefault ? <span className="cxr-quota-badge">{zh ? '默认' : 'Default'}</span> : null}
                    <span className="cxr-quota-badge">
                      {item.dataMode === 'host-isolated' ? (zh ? '独立' : 'isolated') : (zh ? '共享' : 'shared')}
                    </span>
                  </div>
                  <span className="cxr-quota-note">{item.id}</span>
                </div>
                <div className="cxq-profile-item-actions">
                  {itemCanDefault
                    ? (
                      <IconButton
                        tag="button"
                        icon="enable-plugin"
                        label={zh ? `将 ${item.displayName} 设为默认` : `Set ${item.displayName} default`}
                        disabled={itemBusy}
                        onClick={() => void handleSetDefault(item)}
                      />
                    )
                    : null}
                  {canManage
                    ? (
                      <IconButton
                        tag="button"
                        icon="permissions"
                        label={zh ? `登录 ${item.displayName}` : `Sign in ${item.displayName}`}
                        disabled={itemBusy || itemJob?.state === 'starting' || itemJob?.state === 'awaiting-user'}
                        onClick={() => void handleStartLogin(item)}
                      />
                    )
                    : null}
                  {itemCanDelete
                    ? (
                      <IconButton
                        tag="button"
                        icon="delete"
                        theme="danger"
                        label={zh ? `删除 ${item.displayName}` : `Delete ${item.displayName}`}
                        disabled={itemBusy}
                        onClick={() => void handleDelete(item)}
                      />
                    )
                    : null}
                </div>
              </div>
            )
          })}
        </div>
      </div>
    )
    : null

  return (
    <section
      ref={pageRef}
      className="cxr-page cxq-detail-page"
      data-runtime-subscription-detail={primaryKey}
    >
      {showHeaderBar
        ? (
          <div className="cxms-subscriptions-actions" style={{ justifyContent: 'space-between' }}>
            <IconButton
              tag="button"
              icon="back"
              label={zh ? '返回模型服务' : 'Back to model services'}
              onClick={onBack}
            />
            <div className="cxms-subscriptions-actions" data-detail-fallback-actions="true">
              {headerActions}
            </div>
          </div>
        )
        : null}

      <div className="cxq-detail-card">
        <div className="cxq-detail-identity">
          <span className="cxms-sub-icon-box" aria-hidden="true">
            <ModelBrandIcon brand={quotaRuntimeBrand(profile.runtime)} kind="provider" />
            <span className="cxr-quota-tile-dot" data-tone={tone} />
          </span>
          <div>
            <div className="cxms-sub-title-row">
              <h2 className="cxq-detail-title">{title}</h2>
              {profile.planLabel ? <span className="cxr-quota-plan-pill">{profile.planLabel}</span> : null}
            </div>
            <div className="cxms-sub-meta-row">
              {subtitle ? <span>{subtitle}</span> : null}
              {quota ? <span>{quotaSourceLabel(quota.source, zh)}</span> : null}
              {models.length > 0 ? <span>{zh ? `${models.length} 个模型` : `${models.length} models`}</span> : null}
              {quota?.fetchedAt
                ? (
                  <span>
                    {zh ? '更新于 ' : 'Updated '}
                    {formatTimestampCompact(quota.fetchedAt, locale)}
                  </span>
                )
                : null}
            </div>
            {quota && (quota.windows.length > 0 || quota.balance)
              ? (
                <div className="cxms-provider-quota-inline" style={{ marginTop: '8px' }}>
                  <QuotaWindowChips
                    windows={quota.windows}
                    balance={quota.balance}
                    ownerBrand={quotaRuntimeBrand(profile.runtime)}
                    zh={zh}
                  />
                </div>
              )
              : null}
          </div>
        </div>

        {error ? <p className="cxms-profile-error" role="alert">{error}</p> : null}
        {note && effectiveStatus !== 'unauthenticated' ? <p className="cxr-quota-note">{note}</p> : null}

        {Object.values(loginJobs)
          .filter(job => job.state !== 'idle')
          .map(job => (
            <div
              key={`${job.runtime}:${job.profileId}`}
              className="cxms-profile-login-box"
              data-profile-login-state={job.state}
            >
              <span>
                {job.state === 'starting'
                  ? (zh ? '正在启动登录流程...' : 'Starting login flow...')
                  : job.state === 'awaiting-user'
                  ? (zh ? '请在浏览器完成授权：' : 'Complete authorization in browser:')
                  : job.state === 'succeeded'
                  ? (zh ? '登录成功' : 'Signed in successfully')
                  : (job.message ?? (zh ? '登录失败' : 'Login failed'))}
              </span>
              {job.verificationUrl
                ? (
                  <a
                    className="cxr-quota-console-link"
                    href={job.verificationUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <span>{job.verificationUrl}</span>
                    <HostIcon token="external-link" size={11} />
                  </a>
                )
                : null}
              {job.userCode ? <span className="cxms-profile-login-code">{job.userCode}</span> : null}
            </div>
          ))}
      </div>

      <div
        className="cxmsd-tabs"
        role="tablist"
        data-detail-tabs="true"
        aria-label={zh ? '运行时详情视图' : 'Runtime detail views'}
      >
        {detailTabs.map(tab => {
          const selected = resolvedTab === tab.id
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              id={`cxmsd-tab-${tab.id}`}
              className="cxmsd-tab"
              aria-selected={selected}
              aria-controls={`cxmsd-panel-${tab.id}`}
              data-detail-tab={tab.id}
              onClick={() => setActiveTab(tab.id)}
            >
              <span>{tab.label}</span>
              {tab.count !== undefined ? <span className="cxmsd-tab-count">{tab.count}</span> : null}
            </button>
          )
        })}
      </div>

      {resolvedTab === 'usage'
        ? (
          <div role="tabpanel" id="cxmsd-panel-usage" aria-labelledby="cxmsd-tab-usage" data-detail-tabpanel="usage">
            {pairWindowWithCapacity
              ? (
                <div className="cxq-detail-pair" data-detail-layout="paired">
                  {windowsCard}
                  {capacityCard}
                </div>
              )
              : (
                <>
                  {windowsCard}
                  {capacityCard}
                </>
              )}
            <div className="cxq-detail-card" data-detail-section="history" style={{ marginTop: '12px' }}>
              <h3 className="cxq-section-title">{zh ? '历史剩余额度趋势' : 'Historical remaining quota'}</h3>
              <QuotaHistoryChart
                points={history}
                activeWindows={quota?.windows}
                balance={quota?.balance}
                zh={zh}
                locale={locale}
              />
            </div>
          </div>
        )
        : resolvedTab === 'models'
        ? (
          <div
            role="tabpanel"
            id="cxmsd-panel-models"
            aria-labelledby="cxmsd-tab-models"
            data-detail-tabpanel="models"
            className="cxq-detail-card"
          >
            {models.length === 0
              ? (
                <EmptyState
                  family="model-services"
                  icon="models-read"
                  presentation="compact"
                  state="empty"
                  title={zh ? '暂无可用模型' : 'No models available'}
                />
              )
              : (
                <>
                  <div className="cxmsd-models-search">
                    <ManagerBrowseSearch
                      kind="model-services"
                      locale={locale}
                      value={modelQuery}
                      onChange={setModelQuery}
                    />
                  </div>
                  {filteredModels.length === 0
                    ? (
                      <EmptyState
                        family="model-services"
                        icon="models-read"
                        presentation="compact"
                        state="search"
                        title={zh ? '没有匹配的模型' : 'No matching models'}
                      />
                    )
                    : (
                      <ul className="cxms-model-list" aria-label={`${title} · ${zh ? '模型列表' : 'Models'}`}>
                        {filteredModels.map(item => {
                          const isDefault = defaultModelId === item.id
                          const showSlug = item.label.toLocaleLowerCase() !== item.id.toLocaleLowerCase()
                          return (
                            <li key={item.id} data-model-id={item.id} data-default={isDefault ? 'true' : undefined}>
                              <span className="cxms-model-icon-box" aria-hidden="true">
                                <ModelBrandIcon
                                  brand={item.selectorBrand ?? inferModelBrand(item.id, item.label)}
                                  kind="model"
                                />
                              </span>
                              <span className="cxms-model-identity">
                                <strong>{item.label}</strong>
                              </span>
                              <span className="cxms-model-meta">
                                {showSlug ? <span className="cxms-model-slug">{item.id}</span> : null}
                                {isDefault
                                  ? <span className="cxms-pill" data-tone="accent">{zh ? '默认' : 'Default'}</span>
                                  : null}
                                {item.group ? <small className="cxms-model-group">{item.group}</small> : null}
                              </span>
                              <CopyModelIdButton modelId={item.id} locale={locale} />
                            </li>
                          )
                        })}
                      </ul>
                    )}
                </>
              )}
          </div>
        )
        : resolvedTab === 'devices'
        ? (
          <div role="tabpanel" id="cxmsd-panel-devices" aria-labelledby="cxmsd-tab-devices">
            <ModelServiceDevicesTab
              serviceId={profile.runtime}
              summary={deviceSummary}
              allDevices={meshServices.devices}
              canManage={canManage}
              zh={zh}
              onSave={meshServices.saveServiceDevices}
            />
          </div>
        )
        : (
          <div
            role="tabpanel"
            id="cxmsd-panel-profiles"
            aria-labelledby="cxmsd-tab-profiles"
            data-detail-tabpanel="profiles"
          >
            {associatedProfilesCard}
          </div>
        )}
    </section>
  )
}
