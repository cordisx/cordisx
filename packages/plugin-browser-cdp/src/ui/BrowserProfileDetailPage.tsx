import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import { Input } from 'tdesign-react/es/input/index.js'
import { Radio, RadioGroup } from 'tdesign-react/es/radio/index.js'
import { Select } from 'tdesign-react/es/select/index.js'
import { Switch } from 'tdesign-react/es/switch/index.js'
import type {
  BrowserMeshAccessLevel,
  BrowserProfile,
  BrowserProfileMode,
  BrowserViewportMode,
  PublicBrowserProfile,
} from '../types.js'
import { ArrowLeftIcon, GlobeIcon, LockIcon, UserIcon } from './browser-cdp-icons.js'

export type BrowserConfigScope = 'user' | 'platform'

export interface BrowserProfileSchemaField {
  readonly key: keyof DraftValues
  readonly type: 'boolean' | 'string' | 'select'
  readonly label: string
  readonly description: string
  readonly placeholder?: string | undefined
  readonly badge?: string | undefined
  readonly privileged?: boolean | undefined
  readonly options?: readonly { readonly value: string; readonly label: string }[] | undefined
  readonly visibleWhen?: ((draft: DraftValues) => boolean) | undefined
}

export interface BrowserProfileDetailPageProps {
  readonly locale?: string | undefined
  readonly profile: PublicBrowserProfile
  readonly canManagePlatform: boolean
  readonly canLaunchPrivileged: boolean
  readonly theme?: 'light' | 'dark' | undefined
  readonly onBack: () => void
  readonly onAutoSave: (input: {
    readonly id: string
    readonly layer: BrowserConfigScope
    readonly profile: Partial<BrowserProfile>
    readonly locked?: boolean | undefined
  }) => Promise<void>
  readonly onToggleLock?: ((id: string, locked: boolean) => Promise<void>) | undefined
}

interface DraftValues {
  name: string
  description: string
  mode: BrowserProfileMode
  viewportMode: BrowserViewportMode
  enabled: boolean
  accountLabel: string
  incognito: boolean
  targetNodeId: string
  cdpUrl: string
  autoDiscoverPorts: string
  autoDiscoverPaths: string
  headless: boolean
  profileDirectory: string
  proxyServer: string
  noProxy: string
  windowWidth: string
  windowHeight: string
  extraArgs: string
  executablePath: string
  runAsUser: string
  meshAccessLevel: BrowserMeshAccessLevel
  meshZoneIds: string
}

function toDraft(profile: PublicBrowserProfile): DraftValues {
  return {
    name: profile.name,
    description: profile.description ?? '',
    mode: profile.mode,
    viewportMode: profile.viewportMode ?? 'fit-pane',
    enabled: profile.enabled,
    accountLabel: profile.accountLabel ?? '',
    incognito: Boolean(profile.incognito ?? false),
    targetNodeId: profile.targetNodeId ?? '',
    cdpUrl: '',
    autoDiscoverPorts: (profile.autoDiscoverPorts ?? []).join(', '),
    autoDiscoverPaths: (profile.autoDiscoverPaths ?? []).join(', '),
    headless: Boolean(profile.launchConfig?.headless ?? false),
    profileDirectory: profile.launchConfig?.profileDirectory ?? '',
    proxyServer: profile.launchConfig?.proxyServer ?? '',
    noProxy: profile.launchConfig?.noProxy ?? '',
    windowWidth: String(profile.launchConfig?.windowSize?.width ?? 1280),
    windowHeight: String(profile.launchConfig?.windowSize?.height ?? 800),
    extraArgs: (profile.launchConfig?.extraArgs ?? []).join(' '),
    executablePath: profile.launchConfig?.executablePath ?? '',
    runAsUser: profile.launchConfig?.runAsUser ?? '',
    meshAccessLevel: profile.meshAccessLevel,
    meshZoneIds: (profile.meshZoneIds ?? []).join(', '),
  }
}

function draftToProfilePatch(id: string, draft: DraftValues, canLaunchPrivileged: boolean): Partial<BrowserProfile> {
  const ports = draft.autoDiscoverPorts
    .split(',')
    .map(part => Number(part.trim()))
    .filter(n => Number.isInteger(n) && n >= 1024 && n <= 65535)
  const paths = draft.autoDiscoverPaths
    .split(',')
    .map(part => part.trim())
    .filter(Boolean)
  const extraArgs = draft.extraArgs
    .split(/\s+/u)
    .map(part => part.trim())
    .filter(Boolean)
  const meshZoneIds = draft.meshZoneIds
    .split(',')
    .map(part => part.trim())
    .filter(Boolean)
  const width = Number(draft.windowWidth)
  const height = Number(draft.windowHeight)

  return {
    id,
    name: draft.name.trim() || id,
    description: draft.description.trim() || undefined,
    mode: draft.mode,
    viewportMode: draft.viewportMode,
    enabled: draft.enabled,
    accountLabel: draft.accountLabel.trim() || undefined,
    incognito: draft.incognito,
    targetNodeId: draft.targetNodeId.trim() || undefined,
    cdpUrl: draft.cdpUrl.trim() || undefined,
    autoDiscoverPorts: ports.length > 0 ? ports : undefined,
    autoDiscoverPaths: paths.length > 0 ? paths : undefined,
    launchConfig: draft.mode === 'managed-launch'
      ? {
        headless: draft.headless,
        profileDirectory: draft.profileDirectory.trim() || undefined,
        proxyServer: draft.proxyServer.trim() || undefined,
        noProxy: draft.noProxy.trim() || undefined,
        windowSize: Number.isInteger(width) && Number.isInteger(height) ? { width, height } : undefined,
        extraArgs: extraArgs.length > 0 ? extraArgs : undefined,
        ...(canLaunchPrivileged && draft.executablePath.trim()
          ? { executablePath: draft.executablePath.trim() }
          : {}),
        ...(canLaunchPrivileged && draft.runAsUser.trim() ? { runAsUser: draft.runAsUser.trim() } : {}),
      }
      : undefined,
    meshAccessLevel: draft.meshAccessLevel,
    meshZoneIds: meshZoneIds.length > 0 ? meshZoneIds : undefined,
  }
}

/**
 * Build declarative `SchemaForm`-compatible fields with `visibleWhen` progressive disclosure.
 */
export function buildBrowserProfileSchemaFields(input: {
  readonly zh: boolean
  readonly hasCdpUrl: boolean
  readonly canLaunchPrivileged: boolean
}): readonly BrowserProfileSchemaField[] {
  const { zh, hasCdpUrl, canLaunchPrivileged } = input
  return [
    {
      key: 'enabled',
      type: 'boolean',
      label: zh ? '启用此配置' : 'Enabled',
      description: zh
        ? '启用后可在对话右侧浏览器窗口中直接选用。'
        : 'Make this profile selectable in the right-side browser pane.',
    },
    {
      key: 'name',
      type: 'string',
      label: zh ? '配置名称' : 'Profile name',
      description: zh
        ? '显示在侧边浏览器选择器和 Mesh 节点名称中。'
        : 'Displayed in browser picker and Mesh device nodes.',
    },
    {
      key: 'mode',
      type: 'select',
      label: zh ? '连接模式' : 'Connection mode',
      description: zh
        ? '支持免重启自动发现、手动/远端 CDP 端点或托管启动隔离浏览器。'
        : 'Auto-discover running Chrome, connect to a manual/remote CDP endpoint, or launch an isolated Chrome.',
      options: [
        { value: 'auto-discover', label: zh ? '自动发现已运行 Chrome' : 'Auto-discover running Chrome' },
        { value: 'manual-cdp', label: zh ? '手动 / 远端 CDP 端点' : 'Manual / Remote CDP endpoint' },
        { value: 'managed-launch', label: zh ? '托管启动隔离 Chrome' : 'Managed isolated launch' },
      ],
    },
    {
      key: 'viewportMode',
      type: 'select',
      label: zh ? '窗口尺寸模式' : 'Viewport sizing mode',
      description: zh
        ? '默认自适应右侧栏宽度并跟随拖拽实时重排网页；选择保持原窗口大小则按比例缩放展示。'
        : 'Default fits the right pane width and reflows live while dragging; Native keeps the original window size scaled.',
      options: [
        { value: 'fit-pane', label: zh ? '自适应窗口大小（默认）' : 'Fit pane size (default)' },
        { value: 'native', label: zh ? '保持原窗口大小' : 'Keep original window size' },
      ],
    },
    {
      key: 'accountLabel',
      type: 'string',
      label: zh ? '账号名称 / 身份标签' : 'Account / Identity label',
      description: zh
        ? '可选：用于区分工作账号、个人账号等，将在标签组合图标中显示。'
        : 'Optional account identity label shown in the stacked tab icon.',
      placeholder: zh ? '例如：工作账号' : 'e.g. Work account',
      visibleWhen: d => !d.incognito,
    },
    {
      key: 'incognito',
      type: 'boolean',
      label: zh ? '无痕 / 匿名模式' : 'Incognito / Anonymous mode',
      description: zh
        ? '开启后标签组合图标将省略账号头像层，仅保留网站、浏览器与设备图标。'
        : 'Omit the account avatar layer from the stacked tab icon.',
    },
    {
      key: 'autoDiscoverPorts',
      type: 'string',
      label: zh ? '本地探测端口' : 'Local probe ports',
      description: zh
        ? '除 DevToolsActivePort 外额外探测的本地端口（逗号分隔）。'
        : 'Additional local CDP ports to probe (comma-separated).',
      placeholder: '9222, 9223',
      visibleWhen: d => d.mode === 'auto-discover',
    },
    {
      key: 'autoDiscoverPaths',
      type: 'string',
      label: zh ? '额外用户数据目录' : 'Extra user-data dirs',
      description: zh
        ? '自动扫描标准 Chrome/Edge/Brave/Arc 目录之外的自定义路径。'
        : 'Additional Chromium user-data directories to scan for DevToolsActivePort.',
      visibleWhen: d => d.mode === 'auto-discover',
    },
    {
      key: 'cdpUrl',
      type: 'string',
      label: zh ? 'CDP 端点地址' : 'CDP endpoint URL',
      description: zh
        ? '仅保存在服务端，绝不向浏览器前端暴露原始调试端口。'
        : 'Stored server-side only; never exposed to the browser frontend.',
      placeholder: hasCdpUrl
        ? (zh ? '已配置（输入新地址以更新）' : 'Configured (enter to rotate)')
        : 'http://127.0.0.1:9222',
      visibleWhen: d => d.mode === 'manual-cdp',
    },
    {
      key: 'targetNodeId',
      type: 'string',
      label: zh ? '远端 Mesh 节点 ID' : 'Remote Mesh node ID',
      description: zh ? '可选：通过已配对的 Mesh 节点转发访问远端浏览器。' : 'Optional: route via a paired Mesh node.',
      placeholder: 'mac-studio-work',
      visibleWhen: d => d.mode === 'manual-cdp',
    },
    {
      key: 'headless',
      type: 'boolean',
      label: zh ? '无头模式 (Headless)' : 'Headless mode',
      description: zh
        ? '开启后使用 --headless=new 在后台静默运行。'
        : 'Run silently in the background via --headless=new.',
      visibleWhen: d => d.mode === 'managed-launch',
    },
    {
      key: 'profileDirectory',
      type: 'string',
      label: zh ? 'Chrome Profile 目录' : 'Profile directory',
      description: zh ? '例如 Default 或 Profile 1。' : 'e.g. Default or Profile 1.',
      placeholder: 'Default',
      visibleWhen: d => d.mode === 'managed-launch',
    },
    {
      key: 'proxyServer',
      type: 'string',
      label: zh ? '代理服务器' : 'Proxy server',
      description: zh ? '支持 http / https / socks5 代理地址。' : 'http, https, or socks5 proxy URL.',
      placeholder: 'http://127.0.0.1:7890',
      visibleWhen: d => d.mode === 'managed-launch',
    },
    {
      key: 'noProxy',
      type: 'string',
      label: 'NO_PROXY',
      description: zh ? '跳过代理的域名或网段列表。' : 'Comma-separated host bypass list.',
      placeholder: 'localhost,127.0.0.1',
      visibleWhen: d => d.mode === 'managed-launch',
    },
    {
      key: 'runAsUser',
      type: 'string',
      label: zh ? 'OS 执行用户身份 (runAsUser)' : 'OS run-as user',
      description: zh
        ? '需平台管理员权限（host.browser.launch-privileged），以指定系统账号隔离运行浏览器。'
        : 'Requires platform-admin permission (host.browser.launch-privileged).',
      placeholder: canLaunchPrivileged
        ? 'browser-sandbox'
        : (zh ? '需要特权启动权限' : 'Privileged permission required'),
      badge: zh ? '管理员特权' : 'Privileged',
      privileged: true,
      visibleWhen: d => d.mode === 'managed-launch',
    },
    {
      key: 'executablePath',
      type: 'string',
      label: zh ? '自定义浏览器可执行路径' : 'Custom executable path',
      description: zh
        ? '留空将自动探测本机 Chrome/Edge/Chromium。'
        : 'Leave blank to auto-detect system Chrome/Chromium.',
      badge: zh ? '管理员特权' : 'Privileged',
      privileged: true,
      visibleWhen: d => d.mode === 'managed-launch',
    },
    {
      key: 'meshAccessLevel',
      type: 'select',
      label: zh ? 'Mesh 远端访问级别' : 'Mesh remote access level',
      description: zh
        ? '连接后自动投影为 Mesh 抽象浏览器设备节点，控制对端节点的访问级别。'
        : 'Projects this browser as an abstract Mesh device node with fail-closed access governance.',
      options: [
        { value: 'disabled', label: zh ? '关闭（仅本机）' : 'Disabled (local only)' },
        { value: 'view-only', label: zh ? '仅查看画面' : 'View only' },
        { value: 'comment-inspect', label: zh ? '批注与 DOM 检查' : 'Comment & inspect' },
        { value: 'interact', label: zh ? '允许轻交互' : 'Light interact' },
        { value: 'full-control', label: zh ? '完整控制' : 'Full control' },
      ],
    },
  ]
}

/**
 * Secondary Settings detail page (`← 浏览器配置 / <名称>`).
 * Uses TDesign subpath controls (`Switch`, `Select`, `Input`, `RadioGroup`) driven by
 * declarative `SchemaForm` fields with conditional `visibleWhen`, admin-only `LayeredScopeSwitch`,
 * real-time auto-save, and zero redundant single-form `<h3>` heading.
 */
export function BrowserProfileDetailPage({
  locale = 'zh-CN',
  profile,
  canManagePlatform,
  canLaunchPrivileged,
  theme,
  onBack,
  onAutoSave,
  onToggleLock,
}: BrowserProfileDetailPageProps) {
  const zh = locale.toLowerCase().startsWith('zh')
  const [scope, setScope] = useState<BrowserConfigScope>(
    canManagePlatform && profile.layer === 'platform' ? 'platform' : 'user',
  )
  const [draft, setDraft] = useState<DraftValues>(() => toDraft(profile))
  const [locked, setLocked] = useState<boolean>(profile.locked)
  const [saveError, setSaveError] = useState<string | undefined>(undefined)
  const debounceRef = useRef<number | undefined>(undefined)

  useEffect(() => {
    setDraft(toDraft(profile))
    setLocked(profile.locked)
  }, [profile])

  const readOnly = scope === 'user' && locked

  const persistNow = useCallback(
    async (nextDraft: DraftValues, nextScope: BrowserConfigScope) => {
      try {
        setSaveError(undefined)
        await onAutoSave({
          id: profile.id,
          layer: nextScope,
          profile: draftToProfilePatch(profile.id, nextDraft, canLaunchPrivileged),
          ...(nextScope === 'platform' ? { locked } : {}),
        })
      } catch (err) {
        setSaveError(err instanceof Error ? err.message : 'Auto-save failed')
      }
    },
    [canLaunchPrivileged, locked, onAutoSave, profile.id],
  )

  const updateDiscrete = useCallback(
    <K extends keyof DraftValues>(key: K, value: DraftValues[K]) => {
      if (readOnly) return
      const next = { ...draft, [key]: value }
      setDraft(next)
      window.clearTimeout(debounceRef.current)
      void persistNow(next, scope)
    },
    [draft, persistNow, readOnly, scope],
  )

  const updateText = useCallback(
    <K extends keyof DraftValues>(key: K, value: DraftValues[K]) => {
      if (readOnly) return
      const next = { ...draft, [key]: value }
      setDraft(next)
      window.clearTimeout(debounceRef.current)
      debounceRef.current = window.setTimeout(() => {
        void persistNow(next, scope)
      }, 550)
    },
    [draft, persistNow, readOnly, scope],
  )

  const flushText = useCallback(() => {
    if (readOnly) return
    window.clearTimeout(debounceRef.current)
    void persistNow(draft, scope)
  }, [draft, persistNow, readOnly, scope])

  useEffect(() => () => window.clearTimeout(debounceRef.current), [])

  const visibleFields = useMemo(() => {
    const all = buildBrowserProfileSchemaFields({
      zh,
      hasCdpUrl: profile.hasCdpUrl,
      canLaunchPrivileged,
    })
    return all.filter(field => (field.visibleWhen ? field.visibleWhen(draft) : true))
  }, [canLaunchPrivileged, draft, profile.hasCdpUrl, zh])

  return (
    <section
      className="cxb-root cxb-settings-page cxh-tdesign-root"
      data-theme={theme}
      data-browser-profile-detail="true"
      aria-label={zh ? `浏览器配置详情：${draft.name}` : `Browser profile detail: ${draft.name}`}
    >
      <div className="cxb-detail-header">
        <div className="cxb-breadcrumb">
          <Button
            size="small"
            variant="outline"
            icon={<ArrowLeftIcon size={13} />}
            onClick={onBack}
          >
            {zh ? '浏览器配置' : 'Browser Profiles'}
          </Button>
          <span>/</span>
          <span>{draft.name || profile.id}</span>
          {locked
            ? (
              <span className="cxb-badge" data-platform-locked-badge="true">
                {zh ? '平台已锁定' : 'Platform locked'}
              </span>
            )
            : null}
        </div>

        {/* Admin-only LayeredScopeSwitch matching HostForm cxf-segmented */}
        {canManagePlatform
          ? (
            <div className="cxf-layered-scope-switch-wrap" data-layered-scope-switch="true">
              <RadioGroup
                className="cxf-segmented cxf-layered-scope-switch"
                theme="button"
                variant="default-filled"
                size="small"
                value={scope}
                aria-label={zh ? '配置层级' : 'Configuration scope'}
                onChange={next => {
                  if (next === 'user' || next === 'platform') setScope(next)
                }}
              >
                <Radio.Button value="user" data-layered-scope="user">
                  <span className="cxb-segmented-option-label">
                    <UserIcon size={13} />
                    <span>{zh ? '个人偏好' : 'Personal'}</span>
                  </span>
                </Radio.Button>
                <Radio.Button value="platform" data-layered-scope="platform">
                  <span className="cxb-segmented-option-label">
                    <GlobeIcon size={13} />
                    <span>{zh ? '平台默认' : 'Platform default'}</span>
                  </span>
                </Radio.Button>
              </RadioGroup>
            </div>
          )
          : null}
      </div>

      {/* Unified declarative SchemaForm rows — zero redundant <h3> heading */}
      <div className="cxb-form-card" data-schema-form="browser-profile">
        {visibleFields.map(field => {
          const fieldDisabled = readOnly || (Boolean(field.privileged) && !canLaunchPrivileged)
          const rawValue = draft[field.key]
          return (
            <div key={field.key} className="cxb-form-row" data-schema-field={field.key}>
              <div className="cxb-form-label-wrap">
                <span className="cxb-form-label">
                  <span>{field.label}</span>
                  {field.badge ? <span className="cxb-badge">{field.badge}</span> : null}
                </span>
                <span className="cxb-form-help">{field.description}</span>
              </div>
              <div className="cxb-form-control">
                {field.type === 'boolean'
                  ? (
                    <Switch
                      size="small"
                      value={Boolean(rawValue)}
                      disabled={fieldDisabled}
                      aria-label={field.label}
                      onChange={checked => updateDiscrete(field.key, Boolean(checked) as DraftValues[typeof field.key])}
                    />
                  )
                  : field.type === 'select'
                  ? (
                    <Select
                      size="small"
                      value={String(rawValue)}
                      disabled={fieldDisabled}
                      options={[...(field.options ?? [])]}
                      aria-label={field.label}
                      onChange={next => updateDiscrete(field.key, String(next) as DraftValues[typeof field.key])}
                    />
                  )
                  : (
                    <Input
                      size="small"
                      value={String(rawValue)}
                      disabled={fieldDisabled}
                      {...(field.placeholder === undefined ? {} : { placeholder: field.placeholder })}
                      aria-label={field.label}
                      onChange={next => updateText(field.key, String(next) as DraftValues[typeof field.key])}
                      onBlur={flushText}
                      onEnter={flushText}
                    />
                  )}
              </div>
            </div>
          )
        })}

        {canManagePlatform && scope === 'platform' && onToggleLock
          ? (
            <div className="cxb-form-row" data-schema-field="platformLock">
              <div className="cxb-form-label-wrap">
                <span className="cxb-form-label">
                  <LockIcon size={13} />
                  <span>{zh ? '锁定此配置禁止个人覆盖' : 'Lock against personal overrides'}</span>
                </span>
                <span className="cxb-form-help">
                  {zh
                    ? '锁定后普通成员将无法在个人偏好层修改此浏览器配置。'
                    : 'Prevents non-admin members from overriding this profile.'}
                </span>
              </div>
              <div className="cxb-form-control">
                <Switch
                  size="small"
                  value={locked}
                  aria-label={zh ? '锁定此配置' : 'Lock profile'}
                  onChange={next => {
                    const nextLocked = Boolean(next)
                    setLocked(nextLocked)
                    void onToggleLock(profile.id, nextLocked)
                  }}
                />
              </div>
            </div>
          )
          : null}
      </div>

      {saveError ? <div className="cxb-toast" role="alert">{saveError}</div> : null}
    </section>
  )
}
