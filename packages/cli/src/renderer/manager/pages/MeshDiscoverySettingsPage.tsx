import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import type { SshDiscoverySettings, SshDiscoverySettingsPatch } from '../../../mesh/ssh-discovery.js'
import type { SchemaFormFieldV1 } from '../../../ui.js'
import { HostThemeProjection } from '../../host-theme.js'
import { LoadingState } from '../../host-ui/BrandLoader.js'
import { SchemaForm } from '../../host-ui/SchemaForm.js'
import type { NotificationCenter } from '../../notifications/model.js'
import { MeshDiscoveryChipField } from '../components/MeshDiscoveryChipField.js'
import { meshCopy, type MeshCopyKey } from '../mesh-copy.js'
import { markMeshSshDiscoverySettingsChanged } from './MeshAddNodePage.js'

const MAX_PROBE_PORTS = 32
const MAX_IGNORED_HOSTS = 128
const MIN_PROBE_TIMEOUT_MS = 1_000
const MAX_PROBE_TIMEOUT_MS = 15_000
const DEFAULT_PROBE_TIMEOUT_MS = 12_000

const PORT_TOKEN_RE = /^\d{1,5}$/u
const IGNORED_HOST_TOKEN_RE = /^[A-Za-z0-9._:*?-]{1,255}$/u

const DEFAULT_SETTINGS: SshDiscoverySettings = {
  probePorts: [],
  enableCustomPortProbe: true,
  enableProcessDiscovery: true,
  ignoredHosts: [],
  probeTimeoutMs: DEFAULT_PROBE_TIMEOUT_MS,
}

function parseClientPortTokens(raw: string): readonly string[] | null {
  const tokens = raw.trim().split(/[\s,;，、]+/u).filter(Boolean)
  if (tokens.length === 0) return []
  const result: string[] = []
  const seen = new Set<number>()
  for (const token of tokens) {
    if (!PORT_TOKEN_RE.test(token)) return null
    const parsed = Number.parseInt(token, 10)
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 65_535) return null
    if (!seen.has(parsed)) {
      seen.add(parsed)
      result.push(String(parsed))
    }
  }
  return result
}

function parseClientIgnoredHostTokens(raw: string): readonly string[] | null {
  const tokens = raw.trim().split(/[\s,;，、]+/u).filter(Boolean)
  if (tokens.length === 0) return []
  const result: string[] = []
  const seenLower = new Set<string>()
  for (const token of tokens) {
    if (!IGNORED_HOST_TOKEN_RE.test(token)) return null
    const lower = token.toLowerCase()
    if (!seenLower.has(lower)) {
      seenLower.add(lower)
      result.push(token)
    }
  }
  return result
}

function normalizeLoadedSettings(raw: Partial<SshDiscoverySettings>): SshDiscoverySettings {
  return {
    probePorts: Array.isArray(raw.probePorts)
      ? raw.probePorts.filter((p): p is number => typeof p === 'number' && Number.isSafeInteger(p))
      : [],
    enableCustomPortProbe: typeof raw.enableCustomPortProbe === 'boolean' ? raw.enableCustomPortProbe : true,
    enableProcessDiscovery: typeof raw.enableProcessDiscovery === 'boolean' ? raw.enableProcessDiscovery : true,
    ignoredHosts: Array.isArray(raw.ignoredHosts)
      ? raw.ignoredHosts.filter((h): h is string => typeof h === 'string' && h.trim().length > 0)
      : [],
    probeTimeoutMs: typeof raw.probeTimeoutMs === 'number' && Number.isFinite(raw.probeTimeoutMs)
      ? Math.max(MIN_PROBE_TIMEOUT_MS, Math.min(MAX_PROBE_TIMEOUT_MS, Math.trunc(raw.probeTimeoutMs)))
      : DEFAULT_PROBE_TIMEOUT_MS,
    ...(typeof raw.updatedAt === 'string' && raw.updatedAt ? { updatedAt: raw.updatedAt } : {}),
  }
}

function settingsToFormRecord(settings: SshDiscoverySettings): Record<string, unknown> {
  return {
    enableCustomPortProbe: settings.enableCustomPortProbe,
    probePorts: settings.probePorts.map(String),
    enableProcessDiscovery: settings.enableProcessDiscovery,
    ignoredHosts: [...settings.ignoredHosts],
    probeTimeoutMs: settings.probeTimeoutMs,
  }
}

export interface MeshDiscoverySettingsPageProps {
  readonly locale: string
  readonly from?: 'mesh' | 'mesh-topology'
  readonly onBack?: () => void
  readonly notifications?: NotificationCenter | undefined
}

/**
 * Dedicated Auto-Discovery Settings sub-page (`/manager/mesh/topology/add/settings` &
 * `/manager/mesh/add/settings`), rendered through the unified Host `SchemaForm` with
 * real-time auto-save and monochrome `HostThemeProjection`.
 */
export function MeshDiscoverySettingsPage({
  locale,
  from = 'mesh-topology',
  notifications,
}: MeshDiscoverySettingsPageProps) {
  const t = useCallback((key: MeshCopyKey) => meshCopy(locale, key), [locale])
  const pageRef = useRef<HTMLElement>(null)

  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [settings, setSettings] = useState<SshDiscoverySettings>(DEFAULT_SETTINGS)
  const settingsRef = useRef<SshDiscoverySettings>(DEFAULT_SETTINGS)
  settingsRef.current = settings
  const [formValue, setFormValue] = useState<Record<string, unknown>>(() => settingsToFormRecord(DEFAULT_SETTINGS))
  const [baseline, setBaseline] = useState<Record<string, unknown>>(() => settingsToFormRecord(DEFAULT_SETTINGS))
  const [saving, setSaving] = useState(false)

  useLayoutEffect(() => {
    const el = pageRef.current
    if (!el) return
    const theme = new HostThemeProjection(el.ownerDocument)
    const detach = theme.attach(el)
    return () => {
      detach()
      theme.dispose()
    }
  }, [loading])

  const notify = useCallback((type: 'success' | 'error' | 'info', message: string) => {
    const bound = notifications?.bind({
      key: 'host:mesh-discovery-settings',
      pluginId: 'host',
      active: () => true,
      presentation: () => ({ name: 'CordisX' }),
    })
    bound?.api.show({ kind: 'host.mesh-discovery-settings', type, message })
    bound?.dispose()
  }, [notifications])

  const loadSettings = useCallback(async (background = false) => {
    if (!background) setLoading(true)
    try {
      const res = await fetch('/api/mesh/discovery/ssh/settings', { credentials: 'same-origin' })
      if (!res.ok) {
        const err = await res.json().catch(() => ({})) as { readonly message?: string }
        setLoadError(err.message ?? t('mesh.discoverySettings.loadError'))
        return
      }
      const data = await res.json() as Partial<SshDiscoverySettings>
      const normalized = normalizeLoadedSettings(data)
      const record = settingsToFormRecord(normalized)
      setLoadError(null)
      settingsRef.current = normalized
      setSettings(normalized)
      setFormValue(record)
      setBaseline(structuredClone(record))
    } catch {
      setLoadError(t('mesh.discoverySettings.loadError'))
    } finally {
      setLoading(false)
    }
  }, [t])

  useEffect(() => {
    void loadSettings(false)
  }, [loadSettings])

  const persistPatch = useCallback(async (patch: SshDiscoverySettingsPatch): Promise<boolean> => {
    setSaving(true)
    try {
      const res = await fetch('/api/mesh/discovery/ssh/settings', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      })
      const data = await res.json().catch(() => ({ ok: false })) as Partial<SshDiscoverySettings> & {
        readonly ok?: boolean
        readonly message?: string
      }
      if (!res.ok || !data.ok) {
        notify('error', data.message ?? t('mesh.discoverySettings.saveFailed'))
        return false
      }
      const committed = normalizeLoadedSettings(data)
      const record = settingsToFormRecord(committed)
      settingsRef.current = committed
      setSettings(committed)
      setFormValue(record)
      setBaseline(structuredClone(record))
      markMeshSshDiscoverySettingsChanged()
      return true
    } catch {
      notify('error', t('mesh.discoverySettings.saveFailed'))
      return false
    } finally {
      setSaving(false)
    }
  }, [notify, t])

  const handleCommitProbePorts = useCallback(async (nextTokens: readonly string[]): Promise<boolean> => {
    const nextPorts = nextTokens.map(token => Number.parseInt(token, 10))
    return await persistPatch({ probePorts: nextPorts })
  }, [persistPatch])

  const handleCommitIgnoredHosts = useCallback(async (nextHosts: readonly string[]): Promise<boolean> => {
    return await persistPatch({ ignoredHosts: nextHosts })
  }, [persistPatch])

  const fields = useMemo<readonly SchemaFormFieldV1[]>(() => {
    const portsGroup = {
      id: 'custom-ports',
      title: t('mesh.discoverySettings.sectionPortsTitle'),
      description: t('mesh.discoverySettings.sectionPortsDesc'),
    } as const
    const rulesGroup = {
      id: 'discovery-rules',
      title: t('mesh.discoverySettings.sectionRulesTitle'),
      description: t('mesh.discoverySettings.sectionRulesDesc'),
    } as const

    return [
      {
        key: 'enableCustomPortProbe',
        type: 'boolean',
        label: t('mesh.discoverySettings.enableCustomPortProbeLabel'),
        description: t('mesh.discoverySettings.enableCustomPortProbeDesc'),
        icon: 'host:globe',
        defaultValue: true,
        group: portsGroup,
      },
      {
        key: 'probePorts',
        type: 'custom',
        role: 'multiline',
        label: t('mesh.discoverySettings.probePortsLabel'),
        description: t('mesh.discoverySettings.probePortsDesc'),
        icon: 'host:layers',
        visibleWhen: { field: 'enableCustomPortProbe', equals: true },
        group: portsGroup,
      },
      {
        key: 'enableProcessDiscovery',
        type: 'boolean',
        label: t('mesh.discoverySettings.enableProcessDiscoveryLabel'),
        description: t('mesh.discoverySettings.enableProcessDiscoveryDesc'),
        icon: 'host:cluster',
        defaultValue: true,
        group: rulesGroup,
      },
      {
        key: 'ignoredHosts',
        type: 'custom',
        role: 'multiline',
        label: t('mesh.discoverySettings.ignoredHostsLabel'),
        description: t('mesh.discoverySettings.ignoredHostsDesc'),
        icon: 'host:shield-check',
        group: rulesGroup,
      },
      {
        key: 'probeTimeoutMs',
        type: 'integer',
        label: t('mesh.discoverySettings.probeTimeoutLabel'),
        description: t('mesh.discoverySettings.probeTimeoutDesc'),
        icon: 'host:clock',
        defaultValue: DEFAULT_PROBE_TIMEOUT_MS,
        min: MIN_PROBE_TIMEOUT_MS,
        max: MAX_PROBE_TIMEOUT_MS,
        step: 500,
        group: rulesGroup,
      },
    ]
  }, [t])

  const renderFieldControls = useMemo(() => ({
    probePorts: ({ disabled }: { readonly value: unknown; readonly disabled: boolean }) => (
      <MeshDiscoveryChipField
        items={settings.probePorts.map(String)}
        placeholder={t('mesh.add.probePortsPlaceholder')}
        inputAriaLabel={t('mesh.discoverySettings.probePortsLabel')}
        addLabel={t('mesh.add.probePortsAdd')}
        clearLabel={t('mesh.discoverySettings.clearAll')}
        emptyHint={t('mesh.add.probePortsEmptyHint')}
        removeItemLabel={t('mesh.add.probePortsRemoveLabel')}
        invalidMessage={t('mesh.add.probePortsInvalid')}
        maxItems={MAX_PROBE_PORTS}
        disabled={disabled}
        dataPrefix="probe-ports"
        chipDataAttr="data-mesh-probe-port-chip"
        removeDataAttr="data-mesh-probe-port-remove"
        parseTokens={parseClientPortTokens}
        onCommit={handleCommitProbePorts}
      />
    ),
    ignoredHosts: ({ disabled }: { readonly value: unknown; readonly disabled: boolean }) => (
      <MeshDiscoveryChipField
        items={settings.ignoredHosts}
        placeholder={t('mesh.discoverySettings.ignoredHostsPlaceholder')}
        inputAriaLabel={t('mesh.discoverySettings.ignoredHostsLabel')}
        addLabel={t('mesh.add.probePortsAdd')}
        clearLabel={t('mesh.discoverySettings.clearAll')}
        emptyHint={t('mesh.discoverySettings.ignoredHostsEmptyHint')}
        removeItemLabel={t('mesh.discoverySettings.ignoredHostsRemoveLabel')}
        invalidMessage={t('mesh.discoverySettings.ignoredHostsInvalid')}
        maxItems={MAX_IGNORED_HOSTS}
        disabled={disabled}
        dataPrefix="ignored-hosts"
        chipDataAttr="data-mesh-ignored-host-chip"
        removeDataAttr="data-mesh-ignored-host-remove"
        parseTokens={parseClientIgnoredHostTokens}
        dedupeKey={item => item.toLowerCase()}
        onCommit={handleCommitIgnoredHosts}
      />
    ),
  }), [handleCommitIgnoredHosts, handleCommitProbePorts, settings.ignoredHosts, settings.probePorts, t])

  const handleSchemaSubmit = useCallback(async ({ value }: { readonly value: Readonly<Record<string, unknown>> }) => {
    const current = settingsRef.current
    const nextEnableCustom = value.enableCustomPortProbe !== false
    const nextEnableProcess = value.enableProcessDiscovery !== false
    const rawTimeout = typeof value.probeTimeoutMs === 'number'
      ? Math.trunc(value.probeTimeoutMs)
      : current.probeTimeoutMs
    const patch: {
      enableCustomPortProbe?: boolean
      enableProcessDiscovery?: boolean
      probeTimeoutMs?: number
    } = {}
    if (nextEnableCustom !== current.enableCustomPortProbe) {
      patch.enableCustomPortProbe = nextEnableCustom
    }
    if (nextEnableProcess !== current.enableProcessDiscovery) {
      patch.enableProcessDiscovery = nextEnableProcess
    }
    if (
      Number.isSafeInteger(rawTimeout)
      && rawTimeout >= MIN_PROBE_TIMEOUT_MS
      && rawTimeout <= MAX_PROBE_TIMEOUT_MS
      && rawTimeout !== current.probeTimeoutMs
    ) {
      patch.probeTimeoutMs = rawTimeout
    }
    if (Object.keys(patch).length === 0) return
    await persistPatch(patch)
  }, [persistPatch])

  return (
    <section
      ref={pageRef}
      className="cxr-page cxr-settings-column cxr-settings-column--form cxh-tdesign-root cxm-discovery-settings-page"
      aria-label={t('mesh.discoverySettings.pageTitle')}
      data-settings-layout="form"
      data-mesh-discovery-settings-page="true"
      data-mesh-discovery-settings-from={from}
    >
      {loading
        ? <LoadingState variant="page" delayed label={t('mesh.discoverySettings.loading')} />
        : loadError
        ? (
          <div className="cxm-discovery-error" role="alert" data-mesh-discovery-settings-error="true">
            <span>{loadError}</span>
            <Button
              tag="button"
              type="button"
              className="cxm-action-btn"
              variant="outline"
              theme="default"
              data-mesh-discovery-settings-retry="true"
              onClick={() => void loadSettings(false)}
            >
              {t('mesh.add.retry')}
            </Button>
          </div>
        )
        : (
          <SchemaForm
            identity="mesh-ssh-discovery-settings"
            fields={fields}
            value={formValue}
            baseline={baseline}
            locale={locale}
            saving={saving}
            hideFooter
            renderFieldControls={renderFieldControls}
            onChange={({ value }) => setFormValue(value as Record<string, unknown>)}
            onSubmit={handleSchemaSubmit}
          />
        )}
    </section>
  )
}
