import { useCallback, useMemo, useState } from 'react'
import useSWR from 'swr'
import { Switch } from 'cordisx/ui'
import { Button } from 'tdesign-react/es/button/index.js'
import { Input } from 'tdesign-react/es/input/index.js'
import { Select } from 'tdesign-react/es/select/index.js'
import type { BrowserProfileMode, PublicBrowserProfile } from '../types.js'
import { type BrowserCdpApiClient, type BrowserProfilesResponse, createBrowserCdpApiClient } from './browser-cdp-api.js'
import { EditIcon, GlobeIcon, LockIcon, PlusIcon, RadarIcon, SearchIcon, TrashIcon } from './browser-cdp-icons.js'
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

  const autoDiscoverProfile = useMemo(
    () => profiles.find(p => p.id === 'local-chrome-discover') ?? profiles.find(p => p.mode === 'auto-discover'),
    [profiles],
  )

  const handleToggleAutoDiscover = useCallback(async () => {
    const target = autoDiscoverProfile
    const id = target?.id ?? 'local-chrome-discover'
    const nextEnabled = !(target?.enabled ?? true)
    const layer = target?.layer === 'platform' && canManagePlatform ? 'platform' : 'user'
    try {
      await api.saveProfile({
        id,
        layer,
        profile: {
          id,
          name: target?.name ?? (zh ? '本机 Chrome 自动发现' : 'Local Chrome Auto-discover'),
          description: target?.description,
          mode: 'auto-discover',
          enabled: nextEnabled,
          autoDiscoverPorts: target?.autoDiscoverPorts ?? [9222, 9223],
          autoDiscoverPaths: target?.autoDiscoverPaths,
          viewportMode: target?.viewportMode ?? 'fit-pane',
          meshAccessLevel: target?.meshAccessLevel ?? 'comment-inspect',
        },
      })
      await mutate()
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to update auto-discover setting')
    }
  }, [api, autoDiscoverProfile, canManagePlatform, mutate, showToast, zh])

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
      className="cxb-root cxb-settings-page cxh-tdesign-root"
      data-theme={theme}
      data-browser-profiles-page="true"
      aria-label={zh ? '浏览器配置' : 'Browser Profiles'}
    >
      {/* Auto-discover local Chrome Switch (belongs in Settings, not in tab connection menu) */}
      <div className="cxb-settings-toggle-card" data-auto-discover-setting="true">
        <div className="cxb-settings-toggle-lead">
          <RadarIcon size={16} />
          <div className="cxb-settings-toggle-copy">
            <span className="cxb-settings-toggle-label">
              {zh ? '自动发现本机 Chrome' : 'Auto-discover local Chrome'}
            </span>
            <span className="cxb-settings-toggle-desc">
              {zh
                ? '自动检测本机已开启远程调试（DevToolsActivePort / 9222）的 Chrome 实例，无需手动重启。'
                : 'Automatically detect running local Chrome instances with remote debugging enabled.'}
            </span>
          </div>
        </div>
        <Switch
          size="small"
          checked={Boolean(autoDiscoverProfile?.enabled ?? true)}
          aria-label={zh ? '自动发现本机 Chrome' : 'Auto-discover local Chrome'}
          data-action="toggle-auto-discover-setting"
          onChange={() => void handleToggleAutoDiscover()}
        />
      </div>

      {/* Unified SearchToolbar: search + mode filter + compact 8px IconButtons (ZERO manual refresh button) */}
      <div
        className="cxb-settings-toolbar"
        role="search"
        aria-label={zh ? '搜索浏览器配置' : 'Search browser profiles'}
      >
        <div className="cxb-search-box">
          <Input
            size="small"
            clearable
            prefixIcon={<SearchIcon size={14} />}
            value={query}
            placeholder={zh ? '搜索浏览器配置名称、模式或节点…' : 'Search browser profiles…'}
            aria-label={zh ? '搜索浏览器配置' : 'Search browser profiles'}
            onChange={value => setQuery(String(value))}
          />
        </div>

        <Select
          size="small"
          autoWidth
          value={modeFilter}
          options={modeFilterOptions}
          aria-label={zh ? '按连接模式筛选' : 'Filter by connection mode'}
          onChange={next => setModeFilter(String(next ?? 'all'))}
        />

        <Button
          size="small"
          shape="square"
          variant="outline"
          className="cxb-icon-btn"
          title={zh ? '扫描本机运行中的 Chrome' : 'Scan local running Chrome'}
          aria-label={zh ? '扫描本机运行中的 Chrome' : 'Scan local running Chrome'}
          disabled={discovering}
          icon={<RadarIcon size={14} />}
          data-action="scan-chrome"
          onClick={() => void handleQuickDiscover()}
        />

        {canManageProfiles
          ? (
            <Button
              size="small"
              shape="square"
              variant="outline"
              className="cxb-icon-btn"
              title={zh ? '新建浏览器配置' : 'Create browser profile'}
              aria-label={zh ? '新建浏览器配置' : 'Create browser profile'}
              icon={<PlusIcon size={14} />}
              data-action="create-profile"
              onClick={() => void handleCreateProfile()}
            />
          )
          : null}
      </div>

      {error
        ? (
          <div className="cxb-list">
            <div className="cxb-empty-stage">
              <p className="cxb-empty-title">{zh ? '无法加载浏览器配置' : 'Unable to load browser profiles'}</p>
              <p className="cxb-empty-desc">{error instanceof Error ? error.message : String(error)}</p>
              <Button size="small" variant="outline" onClick={() => void mutate()}>
                {zh ? '重试' : 'Retry'}
              </Button>
            </div>
          </div>
        )
        : (
          <div className="cxb-list" role="list" aria-label={zh ? '浏览器配置列表' : 'Browser profile list'}>
            {filtered.length === 0
              ? (
                <div className="cxb-empty-stage">
                  <GlobeIcon size={24} />
                  <p className="cxb-empty-title">{zh ? '暂无匹配的浏览器配置' : 'No matching browser profiles'}</p>
                  <p className="cxb-empty-desc">
                    {zh
                      ? '点击右上角 + 新建托管或远端 CDP 配置，或扫描已开启远程调试的本机 Chrome。'
                      : 'Click + to add a managed or remote CDP profile, or scan for running local Chrome.'}
                  </p>
                </div>
              )
              : filtered.map(profile => (
                <div
                  key={profile.id}
                  role="listitem"
                  className="cxb-row"
                  data-profile-row={profile.id}
                  onClick={() => setSelectedProfileId(profile.id)}
                >
                  <div className="cxb-row-main">
                    <span className="cxb-row-icon">
                      <GlobeIcon size={16} />
                    </span>
                    <div className="cxb-row-copy">
                      <div className="cxb-row-title-line">
                        <span className="cxb-row-title">{profile.name}</span>
                        <span className="cxb-badge cxb-badge--active">{modeLabel(profile.mode, zh)}</span>
                        {profile.layer === 'platform'
                          ? <span className="cxb-badge">{zh ? '平台默认' : 'Platform'}</span>
                          : null}
                        {profile.overridden
                          ? <span className="cxb-badge">{zh ? '个人覆盖' : 'Personal override'}</span>
                          : null}
                        {profile.locked
                          ? (
                            <span className="cxb-badge">
                              <LockIcon size={11} />
                              <span>{zh ? '已锁定' : 'Locked'}</span>
                            </span>
                          )
                          : null}
                        {profile.targetNodeId
                          ? <span className="cxb-badge">Mesh · {profile.targetNodeId}</span>
                          : null}
                        {profile.launchConfig?.runAsUser
                          ? <span className="cxb-badge">runAs: {profile.launchConfig.runAsUser}</span>
                          : null}
                      </div>
                      {profile.description
                        ? <span className="cxb-row-desc">{profile.description}</span>
                        : null}
                    </div>
                  </div>

                  {/* Unified 28x28 / 8px RowActions */}
                  <div
                    className="cxb-row-actions"
                    role="group"
                    aria-label={zh ? `${profile.name} 操作` : `${profile.name} actions`}
                    data-row-actions="true"
                    onClick={event => event.stopPropagation()}
                  >
                    <Button
                      size="small"
                      shape="square"
                      variant="text"
                      className="cxb-icon-btn cxb-icon-btn--ghost"
                      title={zh ? '编辑配置' : 'Edit profile'}
                      aria-label={zh ? `编辑 ${profile.name}` : `Edit ${profile.name}`}
                      icon={<EditIcon size={14} />}
                      onClick={() => setSelectedProfileId(profile.id)}
                    />
                    {canManageProfiles && profile.layer !== 'default' && (!profile.locked || canManagePlatform)
                      ? (
                        <Button
                          size="small"
                          shape="square"
                          variant="text"
                          theme="danger"
                          className="cxb-icon-btn cxb-icon-btn--ghost cxb-icon-btn--danger"
                          title={zh ? '删除配置' : 'Delete profile'}
                          aria-label={zh ? `删除 ${profile.name}` : `Delete ${profile.name}`}
                          icon={<TrashIcon size={14} />}
                          onClick={() => void handleDeleteProfile(profile)}
                        />
                      )
                      : null}
                  </div>
                </div>
              ))}
          </div>
        )}

      {toast ? <div className="cxb-toast" role="status">{toast}</div> : null}
    </section>
  )
}
