import { useCallback, useEffect, useRef, useState } from 'react'
import { Switch } from 'tdesign-react/es/switch/index.js'
import type { CordisXSessionPrincipalV1 } from '../../../cli/manager-auth-principal.js'
import { LoadingState } from '../../host-ui/BrandLoader.js'
import { EmptyState } from '../../host-ui/EmptyState.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import panelCss from './plugin-skills-panel.css?inline'

export type PluginSkillStatus = 'installed' | 'disabled' | 'plugin-disabled' | 'conflict-user-owned'

export interface PluginSkillSnapshotItem {
  readonly key: string
  readonly pluginId: string
  readonly pluginName: string
  readonly pluginVersion: string
  readonly pluginEnabled: boolean
  readonly skillName: string
  readonly description: string
  readonly enabled: boolean
  readonly status: PluginSkillStatus
  readonly targetPath: string
  readonly updatedAt?: number
}

interface PluginSkillsListResponse {
  readonly skills?: readonly PluginSkillSnapshotItem[]
}

interface PluginSkillMutationResponse {
  readonly skill?: PluginSkillSnapshotItem
  readonly skills?: readonly PluginSkillSnapshotItem[]
  readonly error?: string
}

type PrincipalWindow = Window & {
  readonly __cordisxSessionPrincipalV1?: CordisXSessionPrincipalV1
}

function statusLabel(status: PluginSkillStatus, zh: boolean): string {
  switch (status) {
    case 'installed':
      return zh ? '已加载' : 'Active'
    case 'disabled':
      return zh ? '已停用' : 'Disabled'
    case 'plugin-disabled':
      return zh ? '插件未启用' : 'Plugin disabled'
    case 'conflict-user-owned':
      return zh ? '自定义同名冲突' : 'Name conflict'
  }
}

function formatTargetPath(targetPath: string, skillName: string): string {
  const marker = `/.agents/skills/`
  const idx = targetPath.indexOf(marker)
  if (idx >= 0) return `~${targetPath.slice(idx)}`
  return targetPath || `~/.agents/skills/${skillName}`
}

export function PluginSkillsPanel({
  locale,
  pluginId,
  showEmpty = false,
}: {
  readonly locale: string
  readonly pluginId?: string | undefined
  readonly showEmpty?: boolean | undefined
}) {
  const zh = locale.toLowerCase().startsWith('zh')
  const embedded = pluginId !== undefined
  const mountedRef = useRef(true)
  const principalWin = (typeof window !== 'undefined' ? window : null) as PrincipalWindow | null
  const isGuestReadOnly = principalWin?.__cordisxSessionPrincipalV1?.mode === 'guest-readonly'

  const [skills, setSkills] = useState<readonly PluginSkillSnapshotItem[]>([])
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [busyKey, setBusyKey] = useState<string | undefined>(undefined)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const loadSkills = useCallback(async () => {
    const win = (typeof window !== 'undefined' ? window : null) as PrincipalWindow | null
    if (win?.__cordisxSessionPrincipalV1?.mode === 'guest-readonly') return
    const fetchFn = win?.fetch ?? (typeof fetch === 'function' ? fetch : undefined)
    if (!fetchFn) return
    try {
      const res = await fetchFn('/api/plugin-skills', { credentials: 'same-origin' })
      if (!mountedRef.current) return
      if (!res.ok) {
        setError(zh ? `无法读取插件 Skill (HTTP ${res.status})` : `Failed to load plugin skills (HTTP ${res.status})`)
        setLoaded(true)
        return
      }
      const data = await res.json() as PluginSkillsListResponse
      if (!mountedRef.current) return
      setSkills(Array.isArray(data.skills) ? data.skills : [])
      setError(undefined)
      setLoaded(true)
    } catch {
      if (!mountedRef.current) return
      setError(zh ? '插件 Skill 接口暂不可用' : 'Plugin skills endpoint unavailable')
      setLoaded(true)
    }
  }, [zh])

  useEffect(() => {
    if (isGuestReadOnly) return
    void loadSkills()
  }, [isGuestReadOnly, loadSkills])

  useEffect(() => {
    if (isGuestReadOnly || typeof window === 'undefined' || typeof document === 'undefined') return
    const onFocus = () => void loadSkills()
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void loadSkills()
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [isGuestReadOnly, loadSkills])

  const handleToggle = async (item: PluginSkillSnapshotItem) => {
    if (!item.pluginEnabled || item.status === 'conflict-user-owned' || busyKey === item.key) return
    const nextEnabled = !item.enabled
    const previousSkills = skills
    setBusyKey(item.key)
    setError(undefined)
    setSkills(current =>
      current.map(entry =>
        entry.key === item.key
          ? {
            ...entry,
            enabled: nextEnabled,
            status: nextEnabled ? 'installed' : 'disabled',
          }
          : entry
      )
    )
    try {
      const fetchFn = (typeof window !== 'undefined' ? window.fetch : undefined) ?? fetch
      const url = `/api/plugin-skills/${encodeURIComponent(item.pluginId)}/${encodeURIComponent(item.skillName)}`
      const res = await fetchFn(url, {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: nextEnabled }),
      })
      if (!res.ok) {
        if (mountedRef.current) {
          setSkills(previousSkills)
          setError(
            zh ? `更新 Skill 状态失败 (HTTP ${res.status})` : `Failed to update skill status (HTTP ${res.status})`,
          )
        }
        return
      }
      const data = await res.json() as PluginSkillMutationResponse
      if (!mountedRef.current) return
      if (Array.isArray(data.skills)) {
        setSkills(data.skills)
      } else if (data.skill) {
        const updated = data.skill
        setSkills(current => current.map(entry => (entry.key === updated.key ? updated : entry)))
      }
    } catch {
      if (mountedRef.current) {
        setSkills(previousSkills)
        setError(zh ? '更新 Skill 状态失败，请重试。' : 'Failed to update skill status. Please try again.')
      }
    } finally {
      if (mountedRef.current) setBusyKey(undefined)
    }
  }

  if (isGuestReadOnly) return null

  const visibleSkills = embedded ? skills.filter(item => item.pluginId === pluginId) : skills
  if (embedded && !showEmpty && (!loaded || error !== undefined || visibleSkills.length === 0)) {
    return null
  }

  const standaloneTab = embedded && showEmpty
  const title = zh ? '插件对话 Skill' : 'Plugin Conversation Skills'
  const subtitle = zh
    ? '已启用的插件 Skill 会自动加载到所有 CordisX 对话中（Codex / Claude Code / AGY / Aiden / DSH 与 Web Chat / / $）；停用后会从对话中移除。'
    : 'Enabled plugin skills are automatically discoverable in all CordisX conversations (Codex / Claude Code / AGY / Aiden / DSH and Web Chat / / $); disabling removes them from conversations.'
  const emptyTitle = standaloneTab
    ? (zh ? '此插件未提供对话 Skill' : 'No conversation skills bundled')
    : (zh ? '暂无已安装的插件 Skill' : 'No plugin skills installed')
  const emptyDescription = standaloneTab
    ? (zh
      ? '当插件包内提供 skills/<name>/SKILL.md 时，会在此显示并支持开关管理。'
      : 'Skills declared under skills/<name>/SKILL.md in this plugin will appear here.')
    : (zh
      ? '安装带有对话 Skill 的插件后，可在此统一启用或停用。'
      : 'Install a plugin that bundles conversation skills to manage them here.')

  return (
    <section
      className={standaloneTab ? 'cxps-section' : embedded ? 'cxps-section cxps-embedded' : 'cxce-section cxps-section'}
      data-testid="cx-plugin-skills-panel"
    >
      <style>{panelCss}</style>
      {standaloneTab
        ? (visibleSkills.length > 0 ? <p className="cxps-subtitle">{subtitle}</p> : null)
        : (
          <div className="cxps-header">
            <div className="cxps-title-row">
              <HostIcon token="plugins" />
              {embedded ? <h3>{title}</h3> : <h2>{title}</h2>}
            </div>
            <p className="cxps-subtitle">{subtitle}</p>
          </div>
        )}

      {error !== undefined ? <p className="cxps-error" role="alert">{error}</p> : null}

      {!loaded && (!embedded || showEmpty)
        ? (
          <div className="cxce-loading-card">
            <LoadingState variant="inline" label={zh ? '正在读取…' : 'Loading…'} />
          </div>
        )
        : visibleSkills.length === 0 && error === undefined
        ? (
          <EmptyState
            icon="plugins"
            presentation="compact"
            title={emptyTitle}
            description={emptyDescription}
          />
        )
        : visibleSkills.length > 0
        ? (
          <div className="cxps-list">
            {visibleSkills.map(item => {
              const checked = item.enabled && item.pluginEnabled
              const disabled = !item.pluginEnabled || item.status === 'conflict-user-owned' || busyKey === item.key
              const displayPath = formatTargetPath(item.targetPath, item.skillName)
              return (
                <div
                  key={item.key}
                  className="cxps-row"
                  data-testid="cx-plugin-skill-row"
                  data-skill-key={item.key}
                >
                  <div className="cxps-row-main">
                    <div className="cxps-row-top">
                      <code className="cxps-skill-chip">${item.skillName}</code>
                      {!embedded ? <span className="cxps-plugin-badge">{item.pluginName}</span> : null}
                      <span className="cxps-status-pill" data-status={item.status}>
                        {statusLabel(item.status, zh)}
                      </span>
                    </div>
                    {item.description ? <p className="cxps-description">{item.description}</p> : null}
                    <span className="cxps-target-path" title={item.targetPath}>{displayPath}</span>
                  </div>
                  <div className="cxps-row-control">
                    <Switch
                      size="small"
                      aria-label={zh ? `启用或停用 ${item.skillName}` : `Toggle ${item.skillName}`}
                      data-testid="cx-plugin-skill-toggle"
                      value={checked}
                      loading={busyKey === item.key}
                      disabled={disabled}
                      onChange={() => void handleToggle(item)}
                    />
                  </div>
                </div>
              )
            })}
          </div>
        )
        : null}
    </section>
  )
}
