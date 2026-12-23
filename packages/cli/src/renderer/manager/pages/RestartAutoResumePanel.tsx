import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CordisXSessionPrincipalV1 } from '../../../cli/manager-auth-principal.js'
import type { SchemaFormFieldV1, SchemaFormSnapshotV1 } from '../../../ui.js'
import { SchemaForm } from '../../host-ui/SchemaForm.js'

export const HOST_EXECUTION_NAMESPACE = 'host.execution'
export const RESTART_AUTO_RESUME_LAYERS_URL = `/api/config/layers/${HOST_EXECUTION_NAMESPACE}`
export const RESTART_AUTO_RESUME_PLATFORM_URL = `/api/config/platform/${HOST_EXECUTION_NAMESPACE}`

export const DEFAULT_RESTART_AUTO_RESUME_ENABLED = false
export const DEFAULT_RESTART_AUTO_RESUME_TTL_MINUTES = 15
export const DEFAULT_RESTART_AUTO_RESUME_MAX_ATTEMPTS = 2
export const MIN_RESTART_AUTO_RESUME_TTL_MINUTES = 1
export const MAX_RESTART_AUTO_RESUME_TTL_MINUTES = 120
export const MIN_RESTART_AUTO_RESUME_MAX_ATTEMPTS = 1
export const MAX_RESTART_AUTO_RESUME_MAX_ATTEMPTS = 5

const HOST_EXECUTION_KEYS = [
  'restartAutoResumeEnabled',
  'restartAutoResumeTtlMinutes',
  'restartAutoResumeMaxAttempts',
] as const

type HostExecutionKey = typeof HOST_EXECUTION_KEYS[number]

type HostExecutionValues = {
  readonly restartAutoResumeEnabled: boolean
  readonly restartAutoResumeTtlMinutes: number
  readonly restartAutoResumeMaxAttempts: number
}

interface LayeredConfigPayload {
  readonly effective?: unknown
  readonly canManagePlatform?: unknown
}

type PrincipalWindow = Window & {
  readonly __cordisxSessionPrincipalV1?: CordisXSessionPrincipalV1
}

const DEFAULT_VALUES: HostExecutionValues = Object.freeze({
  restartAutoResumeEnabled: DEFAULT_RESTART_AUTO_RESUME_ENABLED,
  restartAutoResumeTtlMinutes: DEFAULT_RESTART_AUTO_RESUME_TTL_MINUTES,
  restartAutoResumeMaxAttempts: DEFAULT_RESTART_AUTO_RESUME_MAX_ATTEMPTS,
})

function isGuestReadOnly(win: PrincipalWindow | null): boolean {
  return win?.__cordisxSessionPrincipalV1?.mode === 'guest-readonly'
}

function canSyncWithServer(win: PrincipalWindow | null): win is PrincipalWindow {
  if (!win || isGuestReadOnly(win)) return false
  const protocol = win.location?.protocol
  if (protocol !== 'http:' && protocol !== 'https:') return false
  return typeof win.fetch === 'function' || typeof fetch === 'function'
}

function resolveFetch(win: PrincipalWindow): typeof fetch {
  return typeof win.fetch === 'function' ? win.fetch.bind(win) : fetch
}

function clampInteger(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) return fallback
  if (value < min || value > max) return fallback
  return value
}

function parseHostExecutionValues(raw: unknown): HostExecutionValues {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return DEFAULT_VALUES
  const record = raw as Record<string, unknown>
  return {
    restartAutoResumeEnabled: typeof record.restartAutoResumeEnabled === 'boolean'
      ? record.restartAutoResumeEnabled
      : DEFAULT_RESTART_AUTO_RESUME_ENABLED,
    restartAutoResumeTtlMinutes: clampInteger(
      record.restartAutoResumeTtlMinutes,
      MIN_RESTART_AUTO_RESUME_TTL_MINUTES,
      MAX_RESTART_AUTO_RESUME_TTL_MINUTES,
      DEFAULT_RESTART_AUTO_RESUME_TTL_MINUTES,
    ),
    restartAutoResumeMaxAttempts: clampInteger(
      record.restartAutoResumeMaxAttempts,
      MIN_RESTART_AUTO_RESUME_MAX_ATTEMPTS,
      MAX_RESTART_AUTO_RESUME_MAX_ATTEMPTS,
      DEFAULT_RESTART_AUTO_RESUME_MAX_ATTEMPTS,
    ),
  }
}

function valuesEqual(a: HostExecutionValues, b: HostExecutionValues): boolean {
  return a.restartAutoResumeEnabled === b.restartAutoResumeEnabled
    && a.restartAutoResumeTtlMinutes === b.restartAutoResumeTtlMinutes
    && a.restartAutoResumeMaxAttempts === b.restartAutoResumeMaxAttempts
}

function diffHostExecutionValues(
  next: HostExecutionValues,
  baseline: HostExecutionValues,
): Partial<Record<HostExecutionKey, boolean | number>> {
  const patch: Partial<Record<HostExecutionKey, boolean | number>> = {}
  for (const key of HOST_EXECUTION_KEYS) {
    if (!Object.is(next[key], baseline[key])) patch[key] = next[key]
  }
  return patch
}

function mergeDraftValues(
  raw: Readonly<Record<string, unknown>>,
  fallback: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const merged: Record<string, unknown> = {}
  for (const key of HOST_EXECUTION_KEYS) {
    merged[key] = Object.hasOwn(raw, key) ? raw[key] : fallback[key]
  }
  return merged
}

/**
 * Host platform setting panel for automatic restart recovery.
 * Persists changes in real time through the layered `host.execution` platform API.
 */
export function RestartAutoResumePanel({ locale }: { readonly locale: string }) {
  const zh = locale.toLowerCase().startsWith('zh')
  const mountedRef = useRef(true)
  const inFlightSaveRef = useRef(false)
  const savedValuesRef = useRef<HostExecutionValues>(DEFAULT_VALUES)
  const draftValueRef = useRef<Readonly<Record<string, unknown>>>(DEFAULT_VALUES)

  const [available, setAvailable] = useState(false)
  const [canManagePlatform, setCanManagePlatform] = useState(false)
  const [savedValues, setSavedValues] = useState<HostExecutionValues>(DEFAULT_VALUES)
  const [draftValue, setDraftValue] = useState<Readonly<Record<string, unknown>>>(DEFAULT_VALUES)
  const [saveError, setSaveError] = useState<string | undefined>(undefined)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const applyServerPayload = useCallback((payload: LayeredConfigPayload, forceDraftSync: boolean) => {
    const nextValues = parseHostExecutionValues(payload.effective)
    const prevSaved = savedValuesRef.current
    const draftClean = valuesEqual(parseHostExecutionValues(draftValueRef.current), prevSaved)
      && Object.is(draftValueRef.current.restartAutoResumeTtlMinutes, prevSaved.restartAutoResumeTtlMinutes)
      && Object.is(draftValueRef.current.restartAutoResumeMaxAttempts, prevSaved.restartAutoResumeMaxAttempts)
    savedValuesRef.current = nextValues
    setSavedValues(nextValues)
    setCanManagePlatform(payload.canManagePlatform === true)
    setAvailable(true)
    if (forceDraftSync || draftClean) {
      draftValueRef.current = nextValues
      setDraftValue(nextValues)
    }
  }, [])

  const loadSettings = useCallback(async (forceDraftSync: boolean) => {
    const win = (typeof window !== 'undefined' ? window : null) as PrincipalWindow | null
    if (!canSyncWithServer(win)) return
    if (inFlightSaveRef.current) return
    try {
      const res = await resolveFetch(win)(RESTART_AUTO_RESUME_LAYERS_URL, { credentials: 'same-origin' })
      if (!mountedRef.current || inFlightSaveRef.current) return
      if (!res.ok) return
      const payload = await res.json() as LayeredConfigPayload
      if (!mountedRef.current || inFlightSaveRef.current) return
      if (!payload || typeof payload !== 'object' || !payload.effective || typeof payload.effective !== 'object') return
      applyServerPayload(payload, forceDraftSync)
    } catch {
      // Offline, non-Web host, or missing route: hide panel quietly without breaking the page.
    }
  }, [applyServerPayload])

  useEffect(() => {
    void loadSettings(true)
  }, [loadSettings])

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return
    const onFocus = () => void loadSettings(false)
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void loadSettings(false)
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [loadSettings])

  const fields = useMemo<readonly SchemaFormFieldV1[]>(() => {
    const group = {
      id: 'restart-auto-resume',
      title: zh ? '重启后自动恢复' : 'Restart Auto-Resume',
      description: zh
        ? '服务重启后，自动续跑被中断的运行中任务。手动停止、已完成、已被新消息取代或等待审批的任务不会恢复。'
        : 'Automatically resume interrupted running tasks after a host restart. Manually stopped, completed, superseded, or approval-waiting tasks are skipped.',
      ...(canManagePlatform
        ? {}
        : {
          badge: {
            label: zh ? '仅管理员可修改' : 'Admin only',
            tone: 'neutral' as const,
          },
        }),
    }
    return [
      {
        key: 'restartAutoResumeEnabled',
        type: 'boolean',
        label: zh ? '启用自动恢复' : 'Enable auto-resume',
        description: zh
          ? '默认关闭。开启后，仅对符合条件且未超时的中断任务发起续跑。'
          : 'Off by default. Resumes only eligible interrupted tasks within the recovery window.',
        defaultValue: DEFAULT_RESTART_AUTO_RESUME_ENABLED,
        icon: 'host:refresh',
        group,
      },
      {
        key: 'restartAutoResumeTtlMinutes',
        type: 'integer',
        label: zh ? '恢复窗口（分钟）' : 'Recovery window (minutes)',
        description: zh
          ? '任务中断后允许自动恢复的最长时间，范围 1–120 分钟。'
          : 'Maximum age after interruption for auto-resume, from 1 to 120 minutes.',
        defaultValue: DEFAULT_RESTART_AUTO_RESUME_TTL_MINUTES,
        min: MIN_RESTART_AUTO_RESUME_TTL_MINUTES,
        max: MAX_RESTART_AUTO_RESUME_TTL_MINUTES,
        step: 1,
        icon: 'host:clock',
        visibleWhen: { field: 'restartAutoResumeEnabled', equals: true },
        group,
      },
      {
        key: 'restartAutoResumeMaxAttempts',
        type: 'integer',
        label: zh ? '最大恢复次数' : 'Maximum attempts',
        description: zh
          ? '同一中断任务最多自动续跑的次数，范围 1–5 次。'
          : 'Maximum auto-resume attempts per interrupted task, from 1 to 5.',
        defaultValue: DEFAULT_RESTART_AUTO_RESUME_MAX_ATTEMPTS,
        min: MIN_RESTART_AUTO_RESUME_MAX_ATTEMPTS,
        max: MAX_RESTART_AUTO_RESUME_MAX_ATTEMPTS,
        step: 1,
        icon: 'host:reset',
        visibleWhen: { field: 'restartAutoResumeEnabled', equals: true },
        group,
      },
    ]
  }, [canManagePlatform, zh])

  const handleChange = useCallback((snapshot: SchemaFormSnapshotV1) => {
    const merged = mergeDraftValues(snapshot.value, draftValueRef.current)
    draftValueRef.current = merged
    setDraftValue(merged)
    setSaveError(undefined)
  }, [])

  const handleSubmit = useCallback(async (snapshot: SchemaFormSnapshotV1) => {
    if (!canManagePlatform || !snapshot.valid) return
    const win = (typeof window !== 'undefined' ? window : null) as PrincipalWindow | null
    if (!canSyncWithServer(win)) return

    const candidate = parseHostExecutionValues(mergeDraftValues(snapshot.value, savedValuesRef.current))
    const patch = diffHostExecutionValues(candidate, savedValuesRef.current)
    if (Object.keys(patch).length === 0) return

    inFlightSaveRef.current = true
    setSaveError(undefined)
    try {
      const res = await resolveFetch(win)(RESTART_AUTO_RESUME_PLATFORM_URL, {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ values: patch }),
      })
      if (!mountedRef.current) return
      if (!res.ok) {
        const previous = savedValuesRef.current
        draftValueRef.current = previous
        setDraftValue(previous)
        setSaveError(
          res.status === 403
            ? zh ? '当前账号无权修改平台配置。' : 'You do not have permission to modify platform settings.'
            : zh
            ? `保存失败 (HTTP ${res.status})`
            : `Failed to save settings (HTTP ${res.status})`,
        )
        return
      }
      const payload = await res.json() as LayeredConfigPayload
      if (!mountedRef.current) return
      if (payload && typeof payload === 'object' && payload.effective && typeof payload.effective === 'object') {
        const nextSaved = parseHostExecutionValues(payload.effective)
        savedValuesRef.current = nextSaved
        setSavedValues(nextSaved)
        setCanManagePlatform(payload.canManagePlatform === true)
        const latestDraft = parseHostExecutionValues(draftValueRef.current)
        if (valuesEqual(latestDraft, candidate)) {
          draftValueRef.current = nextSaved
          setDraftValue(nextSaved)
        }
      } else {
        savedValuesRef.current = candidate
        setSavedValues(candidate)
      }
    } catch {
      if (!mountedRef.current) return
      const previous = savedValuesRef.current
      draftValueRef.current = previous
      setDraftValue(previous)
      setSaveError(
        zh ? '暂时无法保存自动恢复设置，请重试。' : 'Could not save auto-resume settings. Please try again.',
      )
    } finally {
      inFlightSaveRef.current = false
    }
  }, [canManagePlatform, zh])

  if (!available) return null

  return (
    <div className="cxce-section" data-restart-auto-resume-panel="true">
      <SchemaForm
        identity="host-execution-restart-auto-resume"
        fields={fields}
        value={draftValue}
        baseline={savedValues}
        locale={locale}
        confirmActions={false}
        hideFooter
        disabled={!canManagePlatform}
        onChange={handleChange}
        onSubmit={handleSubmit}
      />
      {saveError !== undefined
        ? (
          <p className="cxce-inline-notice" data-tone="warning" role="alert">
            <span>{saveError}</span>
          </p>
        )
        : null}
    </div>
  )
}
