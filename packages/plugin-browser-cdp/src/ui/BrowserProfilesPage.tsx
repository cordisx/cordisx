import { useCallback, useMemo, useState } from 'react'
import useSWR from 'swr'
import {
  ActionGroup,
  Button,
  EmptyState,
  FilterToolbar,
  IconButton,
  SearchField,
  Select,
  StatusBadge,
  Switch,
} from 'cordisx/ui'
import type { BrowserProfileMode, PublicBrowserProfile } from '../types.js'
import { type BrowserCdpApiClient, type BrowserProfilesResponse, createBrowserCdpApiClient } from './browser-cdp-api.js'
import { EditIcon, GlobeIcon, LockIcon, PlusIcon, RadarIcon, TrashIcon } from './browser-cdp-icons.js'
import { BrowserProfileDetailPage } from './BrowserProfileDetailPage.js'

export interface BrowserProfilesPageProps {
  readonly locale?: string | undefined
  readonly apiClient?: BrowserCdpApiClient | undefined
  readonly initialData?: BrowserProfilesResponse | undefined
  readonly theme?: 'light' | 'dark' | undefined
}

function modeLabel(mode: BrowserProfileMode, zh: boolean): string {
  if (mode === 'auto-discover') return zh ? '自动发现' : 'Auto-discover'
  if (mode === 'manual-cdp') return zh ? '手动 / 远端 CDP' : 'Manual / Remote CDP'
  return zh ? '托管启动' : 'Managed launch'
}

/**
 * Primary Settings entity-list page (`连接 / 浏览器配置`).
 * Follows `.agents/rules/cordisx-ui-principles.md`:
 * - Unified `1000px` centered browse column;
 * - TDesign `Input` + `Select` + compact `8px` rounded-square `Button` IconButtons (no manual refresh button);
 * - Stale-While-Revalidate (`swr`) auto-refresh on mount, focus, and post-mutation;
 * - Uniform `28x28` / `8px`-radius `RowActions`;
 * - Secondary detail sub-page (`← 浏览器配置 / <名称>`) for editing.
 */
export function BrowserProfilesPage({
  locale = 'zh-CN',
  apiClient: injectedApiClient,
  initialData,
  theme,
}: BrowserProfilesPageProps) {
  const api = useMemo(() => injectedApiClient ?? createBrowserCdpApiClient(), [injectedApiClient])
  const zh = locale.toLowerCase().startsWith('zh')

  const { data, error, mutate } = useSWR<BrowserProfilesResponse>(
    'cordisx:browser-cdp:profiles',
    () => api.listProfiles(),
    {
      ...(initialData === undefined ? {} : { fallbackData: initialData }),
      revalidateOnFocus: true,
      revalidateOnReconnect: true,
      dedupingInterval: 1500,
    },
  )

  const [query, setQuery] = useState('')
  const [modeFilter, setModeFilter] = useState<string>('all')
  const [selectedProfileId, setSelectedProfileId] = useState<string | null>(null)
  const [discovering, setDiscovering] = useState(false)
  const [toast, setToast] = useState<string | undefined>(undefined)

  const showToast = useCallback((message: string) => {
    setToast(message)
    window.setTimeout(() => {
      setToast(current => (current === message ? undefined : current))
    }, 3000)
  }, [])

  const profiles = data?.profiles ?? []
  const canManagePlatform = data?.canManagePlatform ?? false
  const canLaunchPrivileged = data?.canLaunchPrivileged ?? false
  const canManageProfiles = data?.canManageProfiles ?? canManagePlatform

  const selectedProfile = useMemo(
    () => (selectedProfileId ? profiles.find(p => p.id === selectedProfileId) : undefined),
    [profiles, selectedProfileId],
  )

  const modeFilterOptions = useMemo(
    () => [
      { value: 'all', label: zh ? '全部模式' : 'All modes' },
      { value: 'auto-discover', label: zh ? '自动发现' : 'Auto-discover' },
      { value: 'manual-cdp', label: zh ? '手动 / 远端 CDP' : 'Manual / Remote CDP' },
      { value: 'managed-launch', label: zh ? '托管启动' : 'Managed launch' },
    ],
    [zh],
  )

  const autoDiscoverProfileId = useMemo(
    () =>
      profiles.find(p => p.id === 'local-chrome-discover')?.id
        ?? profiles.find(p => p.mode === 'auto-discover')?.id,
    [profiles],
  )

  const handleToggleProfileEnabled = useCallback(
    async (profile: PublicBrowserProfile, nextEnabled: boolean) => {
      const layer = profile.layer === 'platform' && canManagePlatform ? 'platform' : 'user'
      try {
        await api.saveProfile({
          id: profile.id,
          layer,
          profile: {
            id: profile.id,
            name: profile.name,
            description: profile.description,
            mode: profile.mode,
            enabled: nextEnabled,
            autoDiscoverPorts: profile.autoDiscoverPorts,
            autoDiscoverPaths: profile.autoDiscoverPaths,
            viewportMode: profile.viewportMode ?? 'fit-pane',
            accountLabel: profile.accountLabel,
            incognito: profile.incognito,
            targetNodeId: profile.targetNodeId,
            meshAccessLevel: profile.meshAccessLevel,
          },
        })
        await mutate()
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to update browser profile')
      }
    },
    [api, canManagePlatform, mutate, showToast],
  )

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return profiles.filter(profile => {
      if (modeFilter !== 'all' && profile.mode !== modeFilter) return false
      if (!q) return true
      return (
        profile.name.toLowerCase().includes(q)
        || profile.id.toLowerCase().includes(q)
        || (profile.description?.toLowerCase().includes(q) ?? false)
        || (profile.targetNodeId?.toLowerCase().includes(q) ?? false)
        || (profile.accountLabel?.toLowerCase().includes(q) ?? false)
        || (profile.launchConfig?.profileDirectory?.toLowerCase().includes(q) ?? false)
        || (profile.launchConfig?.runAsUser?.toLowerCase().includes(q) ?? false)
      )
    })
  }, [modeFilter, profiles, query])

  const handleCreateProfile = useCallback(async () => {
    const id = `browser-${Date.now().toString(36).slice(-5)}`
    const layer = canManagePlatform ? 'platform' : 'user'
    try {
      await api.saveProfile({
        id,
        layer,
        profile: {
          id,
          name: zh ? '新建浏览器配置' : 'New Browser Profile',
          mode: 'managed-launch',
          enabled: true,
          launchConfig: { headless: false, windowSize: { width: 1280, height: 800 } },
          meshAccessLevel: 'comment-inspect',
        },
      })
      await mutate()
      setSelectedProfileId(id)
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to create profile')
    }
  }, [api, canManagePlatform, mutate, showToast, zh])

  const handleQuickDiscover = useCallback(async () => {
    setDiscovering(true)
    try {
      const endpoints = await api.discoverLocal()
      showToast(
        endpoints.length > 0
          ? (zh
            ? `已发现 ${endpoints.length} 个本机运行中的 Chrome 实例`
            : `Discovered ${endpoints.length} running Chrome instance(s)`)
          : (zh ? '未检测到开启远程调试的本机 Chrome' : 'No running Chrome with remote debugging detected'),
      )
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Auto-discover failed')
    } finally {
      setDiscovering(false)
    }
  }, [api, showToast, zh])

  const handleDeleteProfile = useCallback(
    async (profile: PublicBrowserProfile) => {
      const layer = profile.layer === 'platform' && canManagePlatform ? 'platform' : 'user'
      try {
        await api.deleteProfile(profile.id, layer)
        await mutate()
        showToast(zh ? `已移除 ${profile.name}` : `Removed ${profile.name}`)
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Delete failed')
      }
    },
    [api, canManagePlatform, mutate, showToast, zh],
  )

  if (selectedProfile) {
    return (
      <BrowserProfileDetailPage
        locale={locale}
        profile={selectedProfile}
        canManagePlatform={canManagePlatform}
        canLaunchPrivileged={canLaunchPrivileged}
        theme={theme}
        onBack={() => setSelectedProfileId(null)}
        onAutoSave={async input => {
          await api.saveProfile(input)
          await mutate()
        }}
        onToggleLock={canManagePlatform
          ? async (id, locked) => {
            await api.setProfileLock(id, locked)
            await mutate()
          }
          : undefined}
      />
    )
  }

  return (
    <section
      className="cxb-root cxb-settings-page cxr-page cxr-browse-page cxr-settings-column cxr-settings-column--browse"
      data-theme={theme}
      data-settings-layout="browse"
      data-browser-profiles-page="true"
      aria-label={zh ? '浏览器配置' : 'Browser Profiles'}
    >
      {/* Unified Host FilterToolbar: full-size SearchField + Select + IconButton ActionGroup (ZERO manual refresh) */}
      <FilterToolbar
        className="cxb-filter-toolbar"
        aria-label={zh ? '搜索浏览器配置' : 'Search browser profiles'}
        search={
          <SearchField
            value={query}
            onChange={setQuery}
            clearable
            clearLabel={zh ? '清空搜索' : 'Clear search'}
            placeholder={zh ? '搜索浏览器配置名称、模式或节点…' : 'Search browser profiles…'}
            aria-label={zh ? '搜索浏览器配置' : 'Search browser profiles'}
          />
        }
        filters={[
          <Select
            key="mode"
            className="cxb-mode-filter-select"
            density="default"
            value={modeFilter}
            options={modeFilterOptions}
            aria-label={zh ? '按连接模式筛选' : 'Filter by connection mode'}
            onChange={setModeFilter}
          />,
        ]}
        actions={
          <>
            <IconButton
              size="medium"
              icon={<RadarIcon size={16} />}
              label={zh ? '扫描本机运行中的 Chrome' : 'Scan local running Chrome'}
              disabled={discovering}
              data-action="scan-chrome"
              onClick={() => void handleQuickDiscover()}
            />
            {canManageProfiles
              ? (
                <IconButton
                  size="medium"
                  icon={<PlusIcon size={16} />}
                  label={zh ? '新建浏览器配置' : 'Create browser profile'}
                  data-action="create-profile"
                  onClick={() => void handleCreateProfile()}
                />
              )
              : null}
          </>
        }
      />

      {error
        ? (
          <div className="cxb-list">
            <EmptyState
              title={zh ? '无法加载浏览器配置' : 'Unable to load browser profiles'}
              description={error instanceof Error ? error.message : String(error)}
              action={
                <Button variant="secondary" onClick={() => void mutate()}>
                  {zh ? '重试' : 'Retry'}
                </Button>
              }
            />
          </div>
        )
        : (
          <div className="cxb-list" role="list" aria-label={zh ? '浏览器配置列表' : 'Browser profile list'}>
            {filtered.length === 0
              ? (
                <EmptyState
                  title={zh ? '暂无匹配的浏览器配置' : 'No matching browser profiles'}
                  description={zh
                    ? '点击右上角 + 新建托管或远端 CDP 配置，或扫描已开启远程调试的本机 Chrome。'
                    : 'Click + to add a managed or remote CDP profile, or scan for running local Chrome.'}
                />
              )
              : filtered.map(profile => {
                const isAutoDiscover = profile.id === autoDiscoverProfileId
                const canToggle = !profile.locked || canManagePlatform
                return (
                  <div
                    key={profile.id}
                    role="listitem"
                    className="cxb-row"
                    data-profile-row={profile.id}
                    data-enabled={profile.enabled ? 'true' : 'false'}
                    onClick={() => setSelectedProfileId(profile.id)}
                  >
                    <div className="cxb-row-main">
                      <span className="cxb-row-icon" aria-hidden="true">
                        {isAutoDiscover ? <RadarIcon size={16} /> : <GlobeIcon size={16} />}
                      </span>
                      <div className="cxb-row-copy">
                        <div className="cxb-row-title-line">
                          <span className="cxb-row-title">{profile.name}</span>
                          <StatusBadge tone="neutral">{modeLabel(profile.mode, zh)}</StatusBadge>
                          {profile.layer === 'platform'
                            ? <StatusBadge tone="neutral">{zh ? '平台默认' : 'Platform'}</StatusBadge>
                            : null}
                          {profile.overridden
                            ? <StatusBadge tone="info">{zh ? '个人覆盖' : 'Personal override'}</StatusBadge>
                            : null}
                          {profile.locked
                            ? (
                              <StatusBadge tone="warning">
                                <LockIcon size={11} />
                                <span>{zh ? '已锁定' : 'Locked'}</span>
                              </StatusBadge>
                            )
                            : null}
                          {profile.targetNodeId
                            ? <StatusBadge tone="neutral">Mesh · {profile.targetNodeId}</StatusBadge>
                            : null}
                          {profile.launchConfig?.runAsUser
                            ? <StatusBadge tone="neutral">runAs: {profile.launchConfig.runAsUser}</StatusBadge>
                            : null}
                        </div>
                        {profile.description
                          ? <span className="cxb-row-desc">{profile.description}</span>
                          : null}
                      </div>
                    </div>

                    {/* Uniform Host ActionGroup + right-aligned Switch column */}
                    <div
                      className="cxb-row-actions"
                      data-row-actions="true"
                      onClick={event => event.stopPropagation()}
                    >
                      <ActionGroup label={zh ? `${profile.name} 操作` : `${profile.name} actions`}>
                        <IconButton
                          size="medium"
                          icon={<EditIcon size={15} />}
                          label={zh ? `编辑 ${profile.name}` : `Edit ${profile.name}`}
                          onClick={() => setSelectedProfileId(profile.id)}
                        />
                        {canManageProfiles && profile.layer !== 'default' && (!profile.locked || canManagePlatform)
                          ? (
                            <IconButton
                              size="medium"
                              tone="danger"
                              icon={<TrashIcon size={15} />}
                              label={zh ? `删除 ${profile.name}` : `Delete ${profile.name}`}
                              onClick={() => void handleDeleteProfile(profile)}
                            />
                          )
                          : null}
                      </ActionGroup>
                      <Switch
                        size="medium"
                        checked={profile.enabled}
                        disabled={!canToggle}
                        aria-label={zh ? `启用 ${profile.name}` : `Enable ${profile.name}`}
                        data-action={isAutoDiscover ? 'toggle-auto-discover-setting' : 'toggle-profile-enabled'}
                        data-profile-enabled-switch={profile.id}
                        onChange={nextEnabled => void handleToggleProfileEnabled(profile, nextEnabled)}
                      />
                    </div>
                  </div>
                )
              })}
          </div>
        )}

      {toast ? <div className="cxb-toast" role="status">{toast}</div> : null}
    </section>
  )
}
