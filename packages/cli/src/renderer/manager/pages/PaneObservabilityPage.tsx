import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import { Switch } from 'tdesign-react/es/switch/index.js'
import {
  DEFAULT_PANE_LOGS_SUBDIR,
  DEFAULT_PANE_OBSERVABILITY_CONFIG,
  DEFAULT_PANE_RECORDINGS_SUBDIR,
  DEFAULT_PANE_STORAGE_BASE_DIR,
  isValidPaneStorageBaseDir,
  isValidPaneStorageSubdir,
  PANE_OBSERVABILITY_KEYS,
  type PaneObservabilityConfig,
  type PaneObservabilityConfigKey,
} from '../../../config/layered-config-pane-observability.js'
import type { SchemaFormFieldBadgeV1, SchemaFormFieldV1 } from '../../../ui.js'
import { HostThemeProjection } from '../../host-theme.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { IconButton } from '../../host-ui/IconButton.js'
import { LayeredScopeSwitch, type LayeredScopeValue } from '../../host-ui/LayeredScopeSwitch.js'
import { SchemaForm } from '../../host-ui/SchemaForm.js'
import { hasPaneObservabilityUserOverrides, usePaneObservabilityState } from '../model/pane-observability-client.js'
import pageCss from './pane-observability.css?inline'

const DEBOUNCED_KEYS = new Set<PaneObservabilityConfigKey>([
  'activityLog.retentionDays',
  'activityLog.maxStorageMb',
  'recording.maxSegmentMinutes',
  'recording.retentionDays',
  'storage.baseDir',
  'storage.logsSubdir',
  'storage.recordingsSubdir',
])

const AUTO_SAVE_DEBOUNCE_MS = 500

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}

function readNestedValue(config: PaneObservabilityConfig, key: PaneObservabilityConfigKey): unknown {
  const [section, field] = key.split('.') as [keyof PaneObservabilityConfig, string]
  return (config[section] as unknown as Record<string, unknown>)[field]
}

function readFormValue(form: Readonly<Record<string, unknown>>, key: PaneObservabilityConfigKey): unknown {
  const [section, field] = key.split('.') as [string, string]
  const container = form[section]
  if (container && typeof container === 'object' && !Array.isArray(container)) {
    return (container as Record<string, unknown>)[field]
  }
  return form[key]
}

function validateDraftKey(key: PaneObservabilityConfigKey, value: unknown): boolean {
  if (key === 'activityLog.retentionDays' || key === 'recording.retentionDays') {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 365
  }
  if (key === 'activityLog.maxStorageMb') {
    return typeof value === 'number' && Number.isInteger(value) && value >= 16 && value <= 102400
  }
  if (key === 'recording.maxSegmentMinutes') {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 180
  }
  if (key === 'storage.baseDir') {
    return isValidPaneStorageBaseDir(value)
  }
  if (key === 'storage.logsSubdir' || key === 'storage.recordingsSubdir') {
    return isValidPaneStorageSubdir(value)
  }
  return true
}

function configToFormValue(config: PaneObservabilityConfig): Record<string, unknown> {
  return {
    activityLog: { ...config.activityLog },
    recording: { ...config.recording },
    storage: { ...config.storage },
  }
}

/**
 * Settings page (`会话 / 记录与录屏`) backed by layered `host.pane-observability` config.
 * Rendered 100% via `SchemaForm` + admin-only `LayeredScopeSwitch`, real-time auto-save,
 * SWR automatic revalidation (zero manual refresh button), unified 1000px form column,
 * and zero redundant single-form `<h3>`.
 */
export function PaneObservabilityPage({
  locale,
}: {
  readonly locale: string
}) {
  const containerRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const node = containerRef.current
    if (!node) return
    const projection = new HostThemeProjection(node.ownerDocument)
    const detach = projection.attach(node)
    return () => {
      detach()
      projection.dispose()
    }
  }, [])

  const zh = locale.toLowerCase().startsWith('zh')
  const view = containerRef.current?.ownerDocument.defaultView
  const {
    snapshot,
    revalidate,
    updateUserValues,
    resetUserKey,
    resetAllUserOverrides,
    updatePlatformConfig,
    deleteRecording,
  } = usePaneObservabilityState(view)

  const [scope, setScope] = useState<LayeredScopeValue>('user')
  const [platformBusy, setPlatformBusy] = useState(false)
  const [draftOverrides, setDraftOverrides] = useState<Readonly<Record<string, unknown>>>({})
  const [validationError, setValidationError] = useState<string | undefined>()
  const pendingDebouncedPatch = useRef<Record<string, unknown>>({})
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const canManagePlatform = snapshot.synced && snapshot.canManagePlatform
  const editingPlatform = scope === 'platform' && canManagePlatform
  const activeConfig: PaneObservabilityConfig = editingPlatform ? snapshot.platformConfig : snapshot.config

  const flushDebouncedPatch = useCallback(() => {
    if (debounceTimer.current !== undefined) {
      clearTimeout(debounceTimer.current)
      debounceTimer.current = undefined
    }
    const patch = pendingDebouncedPatch.current
    if (Object.keys(patch).length === 0) return
    pendingDebouncedPatch.current = {}
    if (editingPlatform) {
      setPlatformBusy(true)
      void updatePlatformConfig({ values: patch }).finally(() => setPlatformBusy(false))
    } else {
      void updateUserValues(patch)
    }
  }, [editingPlatform, updatePlatformConfig, updateUserValues])

  // Clear local drafts when switching between personal and platform scopes.
  useEffect(() => {
    setDraftOverrides({})
    setValidationError(undefined)
    pendingDebouncedPatch.current = {}
    if (debounceTimer.current !== undefined) {
      clearTimeout(debounceTimer.current)
      debounceTimer.current = undefined
    }
  }, [editingPlatform])

  useEffect(() => () => {
    if (debounceTimer.current !== undefined) clearTimeout(debounceTimer.current)
  }, [])

  const copy = useMemo(() =>
    zh
      ? {
        desc: '配置侧边栏操作日志（供 AI 按需查询）、屏幕录制与产物存储位置，所有修改实时自动保存。',
        descPlatform: '编辑所有用户的平台默认记录与录屏策略，可按项锁定存储目录或隐私脱敏开关。',
        activityEnabled: '记录侧边栏用户操作日志',
        activityEnabledDesc: '将导航、点击、标注评论等操作以脱敏 JSONL 形式持久化，供 AI 通过 CLI / API 按需查询。',
        captureNavigation: '记录页面与标签切换',
        captureNavigationDesc: '记录浏览器导航、标签切换、侧边栏切换与桌面窗口选择事件。',
        captureClicks: '记录点击与轻交互',
        captureClicksDesc: '记录点击、滚动与按键等交互行为（文本输入自动隐藏敏感内容）。',
        captureReviewComments: '记录审阅标注与截图',
        captureReviewCommentsDesc: '记录界面元素检查（inspect）、标注区域截图与审阅评论提交。',
        captureConsoleErrors: '记录控制台错误',
        captureConsoleErrorsDesc: '记录浏览器侧边栏捕获的运行时或控制台报错，便于 AI 排查问题。',
        redactSensitiveInputs: '自动脱敏敏感输入与凭据',
        redactSensitiveInputsDesc: '自动屏蔽密码框输入、cxk_* 密钥、Bearer Token 与 Authorization 请求头。',
        activityRetentionDays: '日志保留天数',
        activityRetentionDaysDesc: '超过保留期的每日日志文件将自动清理（1–365 天）。',
        activityMaxStorageMb: '日志最大存储空间（MB）',
        activityMaxStorageMbDesc: '超出上限时按时间顺序自动淘汰最早的日志文件（16–102400 MB）。',
        recordingEnabled: '启用侧边栏屏幕录制',
        recordingEnabledDesc: '开启后支持手动或交互自动录制侧边栏帧序列，主机安装 ffmpeg 时自动封装为 WebM。',
        recordingMode: '录屏触发模式',
        recordingModeDesc: '选择手动触发录制、在用户交互时自动录制，或仅保留关闭状态。',
        modeManual: '手动录制',
        modeAuto: '交互时自动录制',
        modeOff: '关闭',
        recordingFps: '录屏帧率（FPS）',
        recordingFpsDesc: '帧率越高画面越连贯，同时占用更多本地磁盘空间。',
        recordingQuality: '录屏画质',
        recordingQualityDesc: '控制单帧压缩质量以平衡清晰度与体积。',
        qualityLow: '低（省空间）',
        qualityMedium: '中（推荐）',
        qualityHigh: '高（清晰）',
        recordingMaxSegment: '单段最大时长（分钟）',
        recordingMaxSegmentDesc: '达到单段时长上限后自动结束当前录制片段（1–180 分钟）。',
        recordingRetentionDays: '录屏保留天数',
        recordingRetentionDaysDesc: '超过保留期的已结束录屏将自动清理（1–365 天）。',
        storageBaseDir: '产物存储根目录',
        storageBaseDirDesc: '默认位于 <CORDISX_HOME>/pane-artifacts，拒绝包含 .. 的路径穿越与系统目录。',
        storageLogsSubdir: '操作日志子目录',
        storageLogsSubdirDesc: '相对于存储根目录的安全子目录名（默认 logs）。',
        storageRecordingsSubdir: '录屏文件子目录',
        storageRecordingsSubdirDesc: '相对于存储根目录的安全子目录名（默认 recordings）。',
        userOverride: '个人覆盖',
        teamOverride: '团队默认',
        lockedBadge: '平台已锁定',
        resetToPlatform: '恢复平台默认',
        lockLabel: '锁定',
        lockedLabel: '已锁定',
        lockHint: '锁定后普通用户不可覆盖此项',
        unlockHint: '解锁后允许用户自定义此项',
        invalidInput: '存在无效路径或超出范围的数值，请修正后自动保存。',
        retry: '重试',
        storageSummaryTitle: '存储用量概览',
        metricTotal: '总占用',
        metricLogs: '日志文件',
        metricRecordings: '录屏会话',
        pathLogsLabel: '日志目录',
        pathRecordingsLabel: '录屏目录',
        recentActivityTitle: '最近侧边栏操作（AI 可查）',
        recentActivityEmpty: '暂无已记录的侧边栏操作。AI 可运行 cordisx pane-activity summary 按需查询。',
        recentRecordingsTitle: '最近录屏记录',
        recentRecordingsEmpty: '暂无已保存的录屏会话。',
        deleteRecording: '删除录屏',
      }
      : {
        desc:
          'Configure AI-queryable sidebar activity logs, screen recording, and artifact storage location. Changes save automatically.',
        descPlatform:
          'Configure platform-wide observability defaults for all users and optionally lock storage or redaction keys.',
        activityEnabled: 'Record sidebar user activity logs',
        activityEnabledDesc:
          'Persist redacted navigation, click, and review actions as JSONL so AI agents can inspect them on demand.',
        captureNavigation: 'Capture navigation & tab switches',
        captureNavigationDesc:
          'Log browser navigation, tab changes, sidebar pane switches, and desktop window selection.',
        captureClicks: 'Capture clicks & light interactions',
        captureClicksDesc: 'Log clicks, scrolling, and key presses while redacting sensitive text inputs.',
        captureReviewComments: 'Capture review annotations & screenshots',
        captureReviewCommentsDesc: 'Log element inspection, annotated region captures, and submitted review comments.',
        captureConsoleErrors: 'Capture console errors',
        captureConsoleErrorsDesc: 'Log runtime and console errors surfaced in browser panes for AI troubleshooting.',
        redactSensitiveInputs: 'Redact sensitive inputs & secrets',
        redactSensitiveInputsDesc:
          'Mask password inputs, cxk_* API keys, Bearer tokens, and Authorization headers automatically.',
        activityRetentionDays: 'Activity log retention (days)',
        activityRetentionDaysDesc: 'Daily log files older than this window are pruned automatically (1–365 days).',
        activityMaxStorageMb: 'Max activity log storage (MB)',
        activityMaxStorageMbDesc: 'Oldest log files are evicted when total size exceeds this cap (16–102400 MB).',
        recordingEnabled: 'Enable sidebar screen recording',
        recordingEnabledDesc:
          'Capture frame sequences manually or on interaction, optionally muxed to WebM when ffmpeg is installed.',
        recordingMode: 'Recording trigger mode',
        recordingModeDesc: 'Choose manual recording, automatic recording on interaction, or off.',
        modeManual: 'Manual',
        modeAuto: 'Auto on interact',
        modeOff: 'Off',
        recordingFps: 'Recording frame rate (FPS)',
        recordingFpsDesc: 'Higher frame rates produce smoother playback at higher disk usage.',
        recordingQuality: 'Recording quality',
        recordingQualityDesc: 'Balance frame clarity against storage footprint.',
        qualityLow: 'Low (compact)',
        qualityMedium: 'Medium (recommended)',
        qualityHigh: 'High (sharp)',
        recordingMaxSegment: 'Max segment duration (minutes)',
        recordingMaxSegmentDesc: 'Automatically stop an active recording segment after this limit (1–180 min).',
        recordingRetentionDays: 'Recording retention (days)',
        recordingRetentionDaysDesc: 'Stopped recordings older than this window are pruned automatically (1–365 days).',
        storageBaseDir: 'Artifact storage base directory',
        storageBaseDirDesc:
          'Defaults to <CORDISX_HOME>/pane-artifacts; path traversal (..) and system roots are rejected.',
        storageLogsSubdir: 'Activity logs subdirectory',
        storageLogsSubdirDesc: 'Safe relative subdirectory under the storage base directory (default: logs).',
        storageRecordingsSubdir: 'Recordings subdirectory',
        storageRecordingsSubdirDesc:
          'Safe relative subdirectory under the storage base directory (default: recordings).',
        userOverride: 'Personal override',
        teamOverride: 'Team default',
        lockedBadge: 'Locked by platform',
        resetToPlatform: 'Reset to platform default',
        lockLabel: 'Lock',
        lockedLabel: 'Locked',
        lockHint: 'Prevent users from overriding this key',
        unlockHint: 'Allow users to customize this key',
        invalidInput: 'Invalid path or out-of-range value. Fix the highlighted draft to auto-save.',
        retry: 'Retry',
        storageSummaryTitle: 'Storage usage overview',
        metricTotal: 'Total size',
        metricLogs: 'Log files',
        metricRecordings: 'Recordings',
        pathLogsLabel: 'Logs dir',
        pathRecordingsLabel: 'Recordings dir',
        recentActivityTitle: 'Recent sidebar activity (AI-queryable)',
        recentActivityEmpty:
          'No sidebar actions recorded yet. AI agents can run `cordisx pane-activity summary` on demand.',
        recentRecordingsTitle: 'Recent recordings',
        recentRecordingsEmpty: 'No saved recordings yet.',
        deleteRecording: 'Delete recording',
      }, [zh])

  const formValue = useMemo<Record<string, unknown>>(() => {
    const base = configToFormValue(activeConfig)
    for (const [key, val] of Object.entries(draftOverrides)) {
      const [section, field] = key.split('.') as [string, string]
      if (section && field && base[section] && typeof base[section] === 'object') {
        ;(base[section] as Record<string, unknown>)[field] = val
      }
    }
    return base
  }, [activeConfig, draftOverrides])

  const fields = useMemo<readonly SchemaFormFieldV1[]>(() => {
    const group = {
      id: 'pane-observability',
      description: editingPlatform ? copy.descPlatform : copy.desc,
    } as const
    const isDisabled = (key: PaneObservabilityConfigKey) =>
      editingPlatform ? platformBusy : (snapshot.synced && snapshot.locked[key] === true)

    return [
      {
        key: 'activityLog.enabled',
        type: 'boolean',
        label: copy.activityEnabled,
        description: copy.activityEnabledDesc,
        defaultValue: DEFAULT_PANE_OBSERVABILITY_CONFIG.activityLog.enabled,
        disabled: isDisabled('activityLog.enabled'),
        icon: 'host:file',
        group,
      },
      {
        key: 'activityLog.captureNavigation',
        type: 'boolean',
        label: copy.captureNavigation,
        description: copy.captureNavigationDesc,
        defaultValue: DEFAULT_PANE_OBSERVABILITY_CONFIG.activityLog.captureNavigation,
        disabled: isDisabled('activityLog.captureNavigation'),
        visibleWhen: { field: 'activityLog.enabled', equals: true },
        group,
      },
      {
        key: 'activityLog.captureClicks',
        type: 'boolean',
        label: copy.captureClicks,
        description: copy.captureClicksDesc,
        defaultValue: DEFAULT_PANE_OBSERVABILITY_CONFIG.activityLog.captureClicks,
        disabled: isDisabled('activityLog.captureClicks'),
        visibleWhen: { field: 'activityLog.enabled', equals: true },
        group,
      },
      {
        key: 'activityLog.captureReviewComments',
        type: 'boolean',
        label: copy.captureReviewComments,
        description: copy.captureReviewCommentsDesc,
        defaultValue: DEFAULT_PANE_OBSERVABILITY_CONFIG.activityLog.captureReviewComments,
        disabled: isDisabled('activityLog.captureReviewComments'),
        visibleWhen: { field: 'activityLog.enabled', equals: true },
        group,
      },
      {
        key: 'activityLog.captureConsoleErrors',
        type: 'boolean',
        label: copy.captureConsoleErrors,
        description: copy.captureConsoleErrorsDesc,
        defaultValue: DEFAULT_PANE_OBSERVABILITY_CONFIG.activityLog.captureConsoleErrors,
        disabled: isDisabled('activityLog.captureConsoleErrors'),
        visibleWhen: { field: 'activityLog.enabled', equals: true },
        group,
      },
      {
        key: 'activityLog.redactSensitiveInputs',
        type: 'boolean',
        label: copy.redactSensitiveInputs,
        description: copy.redactSensitiveInputsDesc,
        defaultValue: DEFAULT_PANE_OBSERVABILITY_CONFIG.activityLog.redactSensitiveInputs,
        disabled: isDisabled('activityLog.redactSensitiveInputs'),
        icon: 'host:shield-check',
        visibleWhen: { field: 'activityLog.enabled', equals: true },
        group,
      },
      {
        key: 'activityLog.retentionDays',
        type: 'integer',
        label: copy.activityRetentionDays,
        description: copy.activityRetentionDaysDesc,
        defaultValue: DEFAULT_PANE_OBSERVABILITY_CONFIG.activityLog.retentionDays,
        min: 1,
        max: 365,
        disabled: isDisabled('activityLog.retentionDays'),
        visibleWhen: { field: 'activityLog.enabled', equals: true },
        group,
      },
      {
        key: 'activityLog.maxStorageMb',
        type: 'integer',
        label: copy.activityMaxStorageMb,
        description: copy.activityMaxStorageMbDesc,
        defaultValue: DEFAULT_PANE_OBSERVABILITY_CONFIG.activityLog.maxStorageMb,
        min: 16,
        max: 102400,
        disabled: isDisabled('activityLog.maxStorageMb'),
        visibleWhen: { field: 'activityLog.enabled', equals: true },
        group,
      },
      {
        key: 'recording.enabled',
        type: 'boolean',
        label: copy.recordingEnabled,
        description: copy.recordingEnabledDesc,
        defaultValue: DEFAULT_PANE_OBSERVABILITY_CONFIG.recording.enabled,
        disabled: isDisabled('recording.enabled'),
        icon: 'host:video-record',
        group,
      },
      {
        key: 'recording.mode',
        type: 'select',
        label: copy.recordingMode,
        description: copy.recordingModeDesc,
        defaultValue: DEFAULT_PANE_OBSERVABILITY_CONFIG.recording.mode,
        disabled: isDisabled('recording.mode'),
        visibleWhen: { field: 'recording.enabled', equals: true },
        options: [
          { value: 'manual', label: copy.modeManual },
          { value: 'auto-on-interact', label: copy.modeAuto },
          { value: 'off', label: copy.modeOff },
        ],
        group,
      },
      {
        key: 'recording.fps',
        type: 'select',
        label: copy.recordingFps,
        description: copy.recordingFpsDesc,
        defaultValue: DEFAULT_PANE_OBSERVABILITY_CONFIG.recording.fps,
        disabled: isDisabled('recording.fps'),
        visibleWhen: { field: 'recording.enabled', equals: true },
        options: [
          { value: 1, label: '1 FPS' },
          { value: 2, label: '2 FPS' },
          { value: 5, label: '5 FPS' },
        ],
        group,
      },
      {
        key: 'recording.quality',
        type: 'select',
        label: copy.recordingQuality,
        description: copy.recordingQualityDesc,
        defaultValue: DEFAULT_PANE_OBSERVABILITY_CONFIG.recording.quality,
        disabled: isDisabled('recording.quality'),
        visibleWhen: { field: 'recording.enabled', equals: true },
        options: [
          { value: 'low', label: copy.qualityLow },
          { value: 'medium', label: copy.qualityMedium },
          { value: 'high', label: copy.qualityHigh },
        ],
        group,
      },
      {
        key: 'recording.maxSegmentMinutes',
        type: 'integer',
        label: copy.recordingMaxSegment,
        description: copy.recordingMaxSegmentDesc,
        defaultValue: DEFAULT_PANE_OBSERVABILITY_CONFIG.recording.maxSegmentMinutes,
        min: 1,
        max: 180,
        disabled: isDisabled('recording.maxSegmentMinutes'),
        visibleWhen: { field: 'recording.enabled', equals: true },
        group,
      },
      {
        key: 'recording.retentionDays',
        type: 'integer',
        label: copy.recordingRetentionDays,
        description: copy.recordingRetentionDaysDesc,
        defaultValue: DEFAULT_PANE_OBSERVABILITY_CONFIG.recording.retentionDays,
        min: 1,
        max: 365,
        disabled: isDisabled('recording.retentionDays'),
        visibleWhen: { field: 'recording.enabled', equals: true },
        group,
      },
      {
        key: 'storage.baseDir',
        type: 'string',
        label: copy.storageBaseDir,
        description: copy.storageBaseDirDesc,
        placeholder: DEFAULT_PANE_STORAGE_BASE_DIR,
        defaultValue: DEFAULT_PANE_STORAGE_BASE_DIR,
        disabled: isDisabled('storage.baseDir'),
        icon: 'host:folder-open',
        group,
      },
      {
        key: 'storage.logsSubdir',
        type: 'string',
        label: copy.storageLogsSubdir,
        description: copy.storageLogsSubdirDesc,
        placeholder: DEFAULT_PANE_LOGS_SUBDIR,
        defaultValue: DEFAULT_PANE_LOGS_SUBDIR,
        disabled: isDisabled('storage.logsSubdir'),
        group,
      },
      {
        key: 'storage.recordingsSubdir',
        type: 'string',
        label: copy.storageRecordingsSubdir,
        description: copy.storageRecordingsSubdirDesc,
        placeholder: DEFAULT_PANE_RECORDINGS_SUBDIR,
        defaultValue: DEFAULT_PANE_RECORDINGS_SUBDIR,
        disabled: isDisabled('storage.recordingsSubdir'),
        group,
      },
    ]
  }, [copy, editingPlatform, platformBusy, snapshot.locked, snapshot.synced])

  const togglePlatformLock = useCallback((key: PaneObservabilityConfigKey) => {
    setPlatformBusy(true)
    const nextLocked = new Set(snapshot.lockedKeys)
    if (nextLocked.has(key)) nextLocked.delete(key)
    else nextLocked.add(key)
    void updatePlatformConfig({ lockedKeys: [...nextLocked] }).finally(() => setPlatformBusy(false))
  }, [snapshot.lockedKeys, updatePlatformConfig])

  const hasOverrides = !editingPlatform && hasPaneObservabilityUserOverrides(snapshot)

  const fieldBadges = useMemo(() => {
    if (!snapshot.synced || editingPlatform) return undefined
    const badges: Record<string, readonly SchemaFormFieldBadgeV1[]> = {}
    for (const key of PANE_OBSERVABILITY_KEYS) {
      if (snapshot.locked[key]) {
        badges[key] = [{ label: copy.lockedBadge, tone: 'warning' }]
      } else if (snapshot.provenance[key] === 'user') {
        badges[key] = [{ label: copy.userOverride, tone: 'accent' }]
      } else if (snapshot.provenance[key] === 'team') {
        badges[key] = [{ label: copy.teamOverride, tone: 'neutral' }]
      }
    }
    return Object.keys(badges).length > 0 ? badges : undefined
  }, [copy.lockedBadge, copy.teamOverride, copy.userOverride, editingPlatform, snapshot])

  const fieldLabelActions = useMemo(() => {
    if (!snapshot.synced || editingPlatform) return undefined
    const actions: Record<string, ReactNode> = {}
    for (const key of PANE_OBSERVABILITY_KEYS) {
      if (!snapshot.locked[key] && snapshot.provenance[key] === 'user') {
        actions[key] = (
          <IconButton
            tag="button"
            size="small"
            icon="reset-configuration"
            label={copy.resetToPlatform}
            data-layered-reset-key={key}
            onClick={() => void resetUserKey(key)}
          />
        )
      }
    }
    return Object.keys(actions).length > 0 ? actions : undefined
  }, [copy.resetToPlatform, editingPlatform, resetUserKey, snapshot])

  const fieldControlTrailers = useMemo(() => {
    if (!editingPlatform) return undefined
    const trailers: Record<string, ReactNode> = {}
    for (const key of PANE_OBSERVABILITY_KEYS) {
      const isLocked = snapshot.locked[key] === true
      trailers[key] = (
        <span
          className="cxpo-lock-trailer"
          data-layered-lock-toggle={key}
          data-locked={isLocked ? 'true' : 'false'}
          title={isLocked ? copy.unlockHint : copy.lockHint}
        >
          <span>{isLocked ? copy.lockedLabel : copy.lockLabel}</span>
          <Switch
            size="small"
            disabled={platformBusy}
            value={isLocked}
            onChange={() => togglePlatformLock(key)}
          />
        </span>
      )
    }
    return trailers
  }, [
    copy.lockHint,
    copy.lockLabel,
    copy.lockedLabel,
    copy.unlockHint,
    editingPlatform,
    platformBusy,
    snapshot.locked,
    togglePlatformLock,
  ])

  const renderGroupHeaderActions = useMemo(() => {
    if (!hasOverrides && !canManagePlatform) return undefined
    return {
      'pane-observability': (
        <div className="cxpo-header-actions">
          {hasOverrides
            ? (
              <Button
                size="small"
                variant="outline"
                data-layered-reset-all="true"
                onClick={() => void resetAllUserOverrides()}
              >
                {copy.resetToPlatform}
              </Button>
            )
            : null}
          <LayeredScopeSwitch
            value={scope}
            onChange={setScope}
            locale={locale}
            canManagePlatform={canManagePlatform}
            disabled={platformBusy}
            dataAttrPrefix="pane-observability"
          />
        </div>
      ),
    }
  }, [canManagePlatform, copy.resetToPlatform, hasOverrides, locale, platformBusy, resetAllUserOverrides, scope])

  const handleFormChange = useCallback(
    ({ value }: { readonly value: Readonly<Record<string, unknown>> }) => {
      const immediatePatch: Record<string, unknown> = {}
      const debouncedPatch: Record<string, unknown> = {}
      const nextDrafts: Record<string, unknown> = { ...draftOverrides }
      let hasInvalid = false

      for (const key of PANE_OBSERVABILITY_KEYS) {
        const nextVal = readFormValue(value, key)
        if (nextVal === undefined) continue
        const savedVal = readNestedValue(activeConfig, key)
        const currentDisplayed = Object.hasOwn(draftOverrides, key) ? draftOverrides[key] : savedVal
        if (Object.is(nextVal, currentDisplayed)) continue

        if (!validateDraftKey(key, nextVal)) {
          nextDrafts[key] = nextVal
          hasInvalid = true
          continue
        }

        delete nextDrafts[key]
        if (Object.is(nextVal, savedVal)) continue
        if (DEBOUNCED_KEYS.has(key)) {
          nextDrafts[key] = nextVal
          debouncedPatch[key] = nextVal
        } else {
          immediatePatch[key] = nextVal
        }
      }

      setDraftOverrides(nextDrafts)
      setValidationError(hasInvalid ? copy.invalidInput : undefined)

      if (Object.keys(immediatePatch).length > 0) {
        if (editingPlatform) {
          setPlatformBusy(true)
          void updatePlatformConfig({ values: immediatePatch }).finally(() => setPlatformBusy(false))
        } else {
          void updateUserValues(immediatePatch)
        }
      }

      if (Object.keys(debouncedPatch).length > 0) {
        pendingDebouncedPatch.current = { ...pendingDebouncedPatch.current, ...debouncedPatch }
        if (debounceTimer.current !== undefined) clearTimeout(debounceTimer.current)
        debounceTimer.current = setTimeout(() => {
          flushDebouncedPatch()
        }, AUTO_SAVE_DEBOUNCE_MS)
      }
    },
    [
      activeConfig,
      copy.invalidInput,
      draftOverrides,
      editingPlatform,
      flushDebouncedPatch,
      updatePlatformConfig,
      updateUserValues,
    ],
  )

  const stats = snapshot.storageStats
  const activeError = validationError ?? snapshot.error

  return (
    <div
      ref={containerRef}
      className="cxh-tdesign-root cxpo-page cxr-settings-column cxr-settings-column--form"
      data-settings-layout="form"
      data-pane-observability-page="true"
      data-layered-config-panel="host.pane-observability"
      data-layered-scope={editingPlatform ? 'platform' : 'user'}
      onBlur={flushDebouncedPatch}
      onKeyDown={event => {
        if (event.key === 'Enter') flushDebouncedPatch()
      }}
    >
      <style>{pageCss}</style>

      {activeError
        ? (
          <div className="cxpo-error-bar" role="alert" data-pane-observability-error="true">
            <span>{activeError}</span>
            {snapshot.error
              ? (
                <Button size="small" variant="outline" onClick={() => void revalidate()}>
                  {copy.retry}
                </Button>
              )
              : null}
          </div>
        )
        : null}

      <SchemaForm
        identity="manager-pane-observability"
        fields={fields}
        value={formValue}
        locale={locale}
        hideFooter
        {...(renderGroupHeaderActions === undefined ? {} : { renderGroupHeaderActions })}
        {...(fieldBadges === undefined ? {} : { fieldBadges })}
        {...(fieldLabelActions === undefined ? {} : { fieldLabelActions })}
        {...(fieldControlTrailers === undefined ? {} : { fieldControlTrailers })}
        onChange={handleFormChange}
      />

      <div className="cxpo-card" role="region" aria-label={copy.storageSummaryTitle} data-pane-storage-summary="true">
        <div className="cxpo-card-title">
          <HostIcon token="host:archive" surfaceToken="host:archive" size={15} />
          <span>{copy.storageSummaryTitle}</span>
        </div>
        <div className="cxpo-metrics">
          <div className="cxpo-metric">
            <span className="cxpo-metric-label">{copy.metricTotal}</span>
            <span className="cxpo-metric-value">{formatBytes(stats?.totalBytes ?? 0)}</span>
          </div>
          <div className="cxpo-metric">
            <span className="cxpo-metric-label">{copy.metricLogs}</span>
            <span className="cxpo-metric-value">
              {stats?.logFileCount ?? 0} ({formatBytes(stats?.logBytes ?? 0)})
            </span>
          </div>
          <div className="cxpo-metric">
            <span className="cxpo-metric-label">{copy.metricRecordings}</span>
            <span className="cxpo-metric-value">
              {stats?.recordingCount ?? 0} ({formatBytes(stats?.recordingBytes ?? 0)})
            </span>
          </div>
        </div>
        <div className="cxpo-paths">
          <div className="cxpo-path-row">
            <span>{copy.pathLogsLabel}:</span>
            <code>{snapshot.resolvedStorage.logsDir}</code>
          </div>
          <div className="cxpo-path-row">
            <span>{copy.pathRecordingsLabel}:</span>
            <code>{snapshot.resolvedStorage.recordingsDir}</code>
          </div>
        </div>
      </div>

      <div className="cxpo-summary-grid">
        <div className="cxpo-card" role="region" aria-label={copy.recentActivityTitle} data-pane-recent-activity="true">
          <div className="cxpo-card-title">
            <HostIcon token="host:file" surfaceToken="host:file" size={15} />
            <span>{copy.recentActivityTitle}</span>
          </div>
          {snapshot.recentEvents.length === 0
            ? <div className="cxpo-empty">{copy.recentActivityEmpty}</div>
            : (
              <ul className="cxpo-list">
                {snapshot.recentEvents.map(event => (
                  <li key={event.id} className="cxpo-list-item">
                    <div className="cxpo-item-main">
                      <span className="cxpo-item-title">{event.summary}</span>
                      <span className="cxpo-item-meta">
                        {event.paneType} · {event.action} · {event.ts.slice(0, 19).replace('T', ' ')}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
        </div>

        <div
          className="cxpo-card"
          role="region"
          aria-label={copy.recentRecordingsTitle}
          data-pane-recent-recordings="true"
        >
          <div className="cxpo-card-title">
            <HostIcon token="host:video-record" surfaceToken="host:video-record" size={15} />
            <span>{copy.recentRecordingsTitle}</span>
          </div>
          {snapshot.recentRecordings.length === 0
            ? <div className="cxpo-empty">{copy.recentRecordingsEmpty}</div>
            : (
              <ul className="cxpo-list">
                {snapshot.recentRecordings.map(rec => (
                  <li key={rec.id} className="cxpo-list-item">
                    <div className="cxpo-item-main">
                      <span className="cxpo-item-title">
                        {rec.paneType} / {rec.paneId}
                      </span>
                      <span className="cxpo-item-meta">
                        {rec.format} · {rec.frameCount}f · {formatBytes(rec.totalBytes)} ·{' '}
                        {rec.startedAt.slice(0, 19).replace('T', ' ')}
                      </span>
                    </div>
                    <IconButton
                      tag="button"
                      size="small"
                      icon="delete"
                      label={copy.deleteRecording}
                      data-delete-recording-id={rec.id}
                      onClick={() => void deleteRecording(rec.id)}
                    />
                  </li>
                ))}
              </ul>
            )}
        </div>
      </div>
    </div>
  )
}
