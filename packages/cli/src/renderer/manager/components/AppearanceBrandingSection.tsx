import { type ChangeEvent, type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import { Switch } from 'tdesign-react/es/switch/index.js'
import type { SchemaFormFieldBadgeV1, SchemaFormFieldV1 } from '../../../ui.js'
import { IconButton } from '../../host-ui/IconButton.js'
import { LayeredScopeSwitch, type LayeredScopeValue } from '../../host-ui/LayeredScopeSwitch.js'
import { SchemaForm } from '../../host-ui/SchemaForm.js'
import {
  type BrandingKey,
  type BrandingLayerName,
  type BrandingMutationResult,
  type BrandingMutationScope,
  useManagerBranding,
} from '../model/branding.js'

const MAX_APP_NAME_LENGTH = 64
const MAX_CLIENT_ICON_BYTES = 512 * 1024

function formatBrandingError(result: BrandingMutationResult, zh: boolean): string {
  switch (result.error) {
    case 'ICON_TOO_LARGE':
      return zh ? '图标文件过大，请选择不超过 512 KiB 的图片。' : 'Icon file is too large (max 512 KiB).'
    case 'UNSAFE_SVG':
      return zh
        ? '出于安全考虑，已拒绝包含脚本或外部引用的 SVG 图标。'
        : 'Rejected unsafe SVG containing scripts, event handlers, or external references.'
    case 'UNSUPPORTED_ICON_FORMAT':
    case 'MIME_MISMATCH':
    case 'EMPTY_ICON':
      return zh ? '仅支持有效的 PNG、WebP 或 SVG 图标文件。' : 'Only valid PNG, WebP, or SVG icon files are supported.'
    case 'CONFIG_KEY_LOCKED':
      return zh ? '该配置项已被平台管理员锁定，无法修改。' : 'This setting is locked by platform policy.'
    case 'FORBIDDEN':
      return zh ? '当前账号无权修改平台默认配置。' : 'You do not have permission to modify platform defaults.'
    case 'INVALID_CONFIG_VALUE':
      return zh ? '应用名称长度需在 1–64 个字符之间。' : 'App name must be 1–64 characters.'
    default:
      return result.message ?? (zh ? '保存失败，请稍后重试。' : 'Failed to save branding changes.')
  }
}

export function AppearanceBrandingSection({
  locale,
  view,
  activeScope: controlledScope,
  hasPageScopeSwitch = false,
}: {
  readonly locale: string
  readonly view: Window | null | undefined
  readonly activeScope?: LayeredScopeValue
  readonly hasPageScopeSwitch?: boolean
}) {
  const zh = locale.toLowerCase().startsWith('zh')
  const {
    branding,
    updateAppName,
    resetAppName,
    uploadIcon,
    resetIcon,
    setPlatformLockedKeys,
  } = useManagerBranding(view)

  const [localScope, setLocalScope] = useState<LayeredScopeValue>('user')
  const usePageScope = controlledScope !== undefined && hasPageScopeSwitch
  const effectiveScope: BrandingMutationScope = !branding.canManagePlatform
    ? 'user'
    : usePageScope
    ? controlledScope
    : localScope
  const isPlatformMode = branding.canManagePlatform && effectiveScope === 'platform'

  const platformAppName =
    typeof branding.layers.platform.appName === 'string' && branding.layers.platform.appName.trim()
      ? branding.layers.platform.appName.trim()
      : 'CordisX'
  const scopedAppName = isPlatformMode ? platformAppName : branding.effective.appName

  const [nameDraft, setNameDraft] = useState(scopedAppName)
  const [busy, setBusy] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [imgFallback, setImgFallback] = useState(false)

  const fileInputRef = useRef<HTMLInputElement>(null)
  const lastSubmittedRef = useRef(scopedAppName)

  useEffect(() => {
    setNameDraft(scopedAppName)
    lastSubmittedRef.current = scopedAppName
  }, [scopedAppName])

  useEffect(() => {
    setImgFallback(false)
  }, [branding.iconUrl])

  const copy = zh
    ? {
      title: '应用名称与 PWA 图标',
      desc: '自定义浏览器标签与桌面 PWA 的应用名称及图标，支持平台默认与个人偏好。',
      appNameLabel: '应用名称',
      appNameDesc: '显示在浏览器标签页与已安装桌面 PWA 标题栏中，最多 64 个字符。',
      appNamePlaceholder: 'CordisX',
      iconLabel: '应用图标',
      iconDesc: '支持 PNG、WebP、SVG，文件不超过 512 KiB。',
      uploadIcon: '上传图标',
      uploading: '上传中…',
      resetDefault: '恢复默认',
      resetPlatformDefault: '恢复平台默认',
      lockLabel: '锁定',
      lockedLabel: '已锁定',
      lockHint: '锁定后成员将无法个人覆盖此项',
      unlockHint: '点击解除平台锁定',
      lockedBadge: '平台已锁定',
      hint: '浏览器标签页图标与标题会立即更新；已安装的桌面 PWA 图标可能需要刷新清单或重新安装后生效。',
      layerLabel: (layer: BrandingLayerName) => {
        if (layer === 'user') return '个人覆盖'
        if (layer === 'team') return '团队策略'
        if (layer === 'platform') return '平台默认'
        return '默认'
      },
    }
    : {
      title: 'App Name & PWA Icon',
      desc: 'Customize the application name and PWA icon with platform defaults and personal overrides.',
      appNameLabel: 'App name',
      appNameDesc: 'Shown in browser tabs and installed desktop PWA title bars (up to 64 characters).',
      appNamePlaceholder: 'CordisX',
      iconLabel: 'App icon',
      iconDesc: 'Supports PNG, WebP, or SVG up to 512 KiB.',
      uploadIcon: 'Upload icon',
      uploading: 'Uploading…',
      resetDefault: 'Reset to default',
      resetPlatformDefault: 'Reset to platform default',
      lockLabel: 'Lock',
      lockedLabel: 'Locked',
      lockHint: 'Lock to prevent personal overrides',
      unlockHint: 'Click to unlock at platform layer',
      lockedBadge: 'Locked by platform',
      hint:
        'Browser tab icon and title update immediately; installed desktop PWA icons may require a manifest refresh or reinstall.',
      layerLabel: (layer: BrandingLayerName) => {
        if (layer === 'user') return 'Personal override'
        if (layer === 'team') return 'Team policy'
        if (layer === 'platform') return 'Platform default'
        return 'Default'
      },
    }

  const nameLockedForUser = !isPlatformMode && branding.locked.appName
  const iconLockedForUser = !isPlatformMode && branding.locked.iconId
  const anyLocked = branding.locked.appName || branding.locked.iconId

  const previewSource: BrandingLayerName = branding.provenance.iconId !== 'default'
    ? branding.provenance.iconId
    : branding.provenance.appName

  const hasPlatformAppName = typeof branding.layers.platform.appName === 'string'
    && branding.layers.platform.appName.length > 0
  const hasPlatformIcon = typeof branding.layers.platform.iconId === 'string'
    && branding.layers.platform.iconId.length > 0
  const hasUserAppName = typeof branding.layers.user.appName === 'string' && branding.layers.user.appName.length > 0
  const hasUserIcon = typeof branding.layers.user.iconId === 'string' && branding.layers.user.iconId.length > 0

  const canResetAppName = isPlatformMode
    ? hasPlatformAppName
    : hasUserAppName && !branding.locked.appName
  const canResetIcon = isPlatformMode
    ? hasPlatformIcon
    : hasUserIcon && !branding.locked.iconId

  const resetAppNameLabel = !isPlatformMode && hasPlatformAppName ? copy.resetPlatformDefault : copy.resetDefault
  const resetIconLabel = !isPlatformMode && hasPlatformIcon ? copy.resetPlatformDefault : copy.resetDefault

  const commitAppName = async (candidate: string) => {
    if (nameLockedForUser) return
    const trimmed = candidate.trim()
    if (trimmed === lastSubmittedRef.current) return
    if (trimmed.length === 0) {
      if (canResetAppName) {
        setErrorMessage(null)
        const result = await resetAppName(effectiveScope)
        if (!result.ok) setErrorMessage(formatBrandingError(result, zh))
      } else {
        setNameDraft(scopedAppName)
      }
      return
    }
    if (trimmed.length > MAX_APP_NAME_LENGTH) {
      setErrorMessage(formatBrandingError({ ok: false, error: 'INVALID_CONFIG_VALUE' }, zh))
      return
    }
    setErrorMessage(null)
    lastSubmittedRef.current = trimmed
    const result = await updateAppName(trimmed, effectiveScope)
    if (!result.ok) {
      lastSubmittedRef.current = scopedAppName
      setErrorMessage(formatBrandingError(result, zh))
    }
  }

  const handleIconFileSelected = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    if (file.size > MAX_CLIENT_ICON_BYTES) {
      setErrorMessage(formatBrandingError({ ok: false, error: 'ICON_TOO_LARGE' }, zh))
      return
    }
    setBusy(true)
    setErrorMessage(null)
    try {
      const result = await uploadIcon(file, effectiveScope)
      if (!result.ok) {
        setErrorMessage(formatBrandingError(result, zh))
      }
    } finally {
      setBusy(false)
    }
  }

  const handleResetIcon = async () => {
    setBusy(true)
    setErrorMessage(null)
    try {
      const result = await resetIcon(effectiveScope)
      if (!result.ok) {
        setErrorMessage(formatBrandingError(result, zh))
      }
    } finally {
      setBusy(false)
    }
  }

  const handleResetAppName = async () => {
    setBusy(true)
    setErrorMessage(null)
    try {
      const result = await resetAppName(effectiveScope)
      if (!result.ok) {
        setErrorMessage(formatBrandingError(result, zh))
      }
    } finally {
      setBusy(false)
    }
  }

  const handleToggleLock = async (key: BrandingKey) => {
    setBusy(true)
    setErrorMessage(null)
    try {
      const next = new Set(branding.lockedKeys)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      const result = await setPlatformLockedKeys([...next])
      if (!result.ok) {
        setErrorMessage(formatBrandingError(result, zh))
      }
    } finally {
      setBusy(false)
    }
  }

  const fields = useMemo<readonly SchemaFormFieldV1[]>(() => {
    const group = {
      id: 'branding',
      title: copy.title,
      description: copy.desc,
    } as const
    return [
      {
        key: 'appName',
        type: 'string',
        label: copy.appNameLabel,
        description: copy.appNameDesc,
        placeholder: copy.appNamePlaceholder,
        defaultValue: 'CordisX',
        disabled: nameLockedForUser || busy,
        icon: 'host:edit',
        group,
      },
      {
        key: 'iconId',
        type: 'custom',
        label: copy.iconLabel,
        description: copy.iconDesc,
        disabled: iconLockedForUser || busy,
        icon: 'host:palette',
        group,
      },
    ]
  }, [
    busy,
    copy.appNameDesc,
    copy.appNameLabel,
    copy.appNamePlaceholder,
    copy.desc,
    copy.iconDesc,
    copy.iconLabel,
    copy.title,
    iconLockedForUser,
    nameLockedForUser,
  ])

  const formValue = useMemo<Readonly<Record<string, unknown>>>(() => ({
    appName: nameDraft,
    iconId: branding.effective.iconId ?? '',
  }), [branding.effective.iconId, nameDraft])

  const formBaseline = useMemo<Readonly<Record<string, unknown>>>(() => ({
    appName: scopedAppName,
    iconId: branding.effective.iconId ?? '',
  }), [branding.effective.iconId, scopedAppName])

  const fieldBadges = useMemo(() => {
    if (isPlatformMode) return undefined
    const badges: Record<string, readonly SchemaFormFieldBadgeV1[]> = {}
    const keys: readonly BrandingKey[] = ['appName', 'iconId']
    for (const key of keys) {
      if (branding.locked[key]) {
        badges[key] = [{ label: copy.lockedBadge, tone: 'warning' }]
      } else if (branding.provenance[key] === 'user') {
        badges[key] = [{ label: copy.layerLabel('user'), tone: 'accent' }]
      } else if (branding.provenance[key] === 'platform') {
        badges[key] = [{ label: copy.layerLabel('platform'), tone: 'neutral' }]
      } else if (branding.provenance[key] === 'team') {
        badges[key] = [{ label: copy.layerLabel('team'), tone: 'neutral' }]
      }
    }
    return Object.keys(badges).length > 0 ? badges : undefined
  }, [branding.locked, branding.provenance, copy, isPlatformMode])

  const fieldLabelActions = useMemo(() => {
    if (!canResetAppName) return undefined
    return {
      appName: (
        <IconButton
          tag="button"
          size="small"
          icon="reset-configuration"
          label={resetAppNameLabel}
          disabled={busy}
          data-branding-reset-name="true"
          onClick={() => void handleResetAppName()}
        />
      ),
    } satisfies Readonly<Record<string, ReactNode>>
  }, [busy, canResetAppName, resetAppNameLabel])

  const fieldControlTrailers = useMemo(() => {
    if (!isPlatformMode) return undefined
    const trailers: Record<string, ReactNode> = {}
    const keys: readonly BrandingKey[] = ['appName', 'iconId']
    for (const key of keys) {
      const isLocked = branding.locked[key]
      trailers[key] = (
        <span
          className="cxap-lock-trailer"
          data-branding-lock-toggle={key}
          data-locked={isLocked ? 'true' : 'false'}
          title={isLocked ? copy.unlockHint : copy.lockHint}
        >
          <span>{isLocked ? copy.lockedLabel : copy.lockLabel}</span>
          <Switch
            size="small"
            disabled={busy}
            value={isLocked}
            onChange={() => void handleToggleLock(key)}
          />
        </span>
      )
    }
    return trailers
  }, [branding.locked, busy, copy.lockHint, copy.lockLabel, copy.lockedLabel, copy.unlockHint, isPlatformMode])

  const renderGroupHeaderActions = useMemo(() => {
    if (usePageScope || !branding.canManagePlatform) return undefined
    return {
      branding: (
        <LayeredScopeSwitch
          value={localScope}
          onChange={next => {
            setLocalScope(next)
            setErrorMessage(null)
          }}
          locale={locale}
          canManagePlatform={branding.canManagePlatform}
          disabled={busy}
          dataAttrPrefix="branding"
        />
      ),
    } satisfies Readonly<Record<string, ReactNode>>
  }, [branding.canManagePlatform, busy, localScope, locale, usePageScope])

  const previewSrc = imgFallback ? '/pwa-icon-192.png' : branding.iconUrl
  const previewTone = previewSource === 'user' ? 'accent' : 'neutral'

  const renderGroupLead = useMemo(() => ({
    branding: (
      <div className="cxap-branding-preview" data-branding-preview="true">
        <div className="cxap-branding-preview-badge">
          <span className="cxap-branding-icon-frame">
            <img
              src={previewSrc}
              alt={branding.effective.appName}
              className="cxap-branding-icon-img"
              data-branding-preview-icon="true"
              onError={() => setImgFallback(true)}
            />
          </span>
          <div className="cxap-branding-preview-meta">
            <div className="cxap-branding-preview-title-row">
              <span className="cxap-branding-preview-name" data-branding-preview-name="true">
                {branding.effective.appName}
              </span>
              <span
                className="cxf-field-badge"
                data-tone={previewTone}
                data-source={previewSource}
                data-branding-provenance-pill="true"
              >
                {copy.layerLabel(previewSource)}
              </span>
              {anyLocked
                ? (
                  <span
                    className="cxf-field-badge"
                    data-tone="warning"
                    data-branding-locked-pill="true"
                  >
                    {copy.lockedBadge}
                  </span>
                )
                : null}
            </div>
            <span className="cxap-branding-preview-sub">{copy.hint}</span>
          </div>
        </div>
        {errorMessage
          ? (
            <div className="cxap-branding-error" role="alert" data-branding-error="true">
              {errorMessage}
            </div>
          )
          : null}
      </div>
    ),
  }), [anyLocked, branding.effective.appName, copy, errorMessage, previewSource, previewSrc, previewTone])

  const renderFieldControls = useMemo(() => ({
    iconId: ({ disabled }: { readonly value: unknown; readonly disabled: boolean }) => (
      <div className="cxf-custom-field-control cxap-branding-icon-actions">
        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/webp,image/svg+xml,.png,.webp,.svg"
          className="cxap-branding-file-input"
          data-branding-icon-input="true"
          onChange={event => void handleIconFileSelected(event)}
        />
        <Button
          tag="button"
          size="small"
          variant="outline"
          disabled={disabled}
          data-branding-upload-btn="true"
          onClick={() => fileInputRef.current?.click()}
        >
          {busy ? copy.uploading : copy.uploadIcon}
        </Button>
        <Button
          tag="button"
          size="small"
          variant="outline"
          disabled={!canResetIcon || busy}
          data-branding-reset-icon="true"
          onClick={() => void handleResetIcon()}
        >
          {resetIconLabel}
        </Button>
      </div>
    ),
  }), [busy, canResetIcon, copy.uploadIcon, copy.uploading, resetIconLabel])

  return (
    <div
      className="cxap-branding-section"
      data-manager-branding-section="true"
      data-branding-scope={effectiveScope}
    >
      <SchemaForm
        identity="manager-appearance-branding"
        fields={fields}
        value={formValue}
        baseline={formBaseline}
        locale={locale}
        hideFooter
        {...(renderGroupHeaderActions === undefined ? {} : { renderGroupHeaderActions })}
        renderGroupLead={renderGroupLead}
        {...(fieldBadges === undefined ? {} : { fieldBadges })}
        {...(fieldLabelActions === undefined ? {} : { fieldLabelActions })}
        {...(fieldControlTrailers === undefined ? {} : { fieldControlTrailers })}
        renderFieldControls={renderFieldControls}
        onChange={({ value }) => {
          const nextName = typeof value.appName === 'string' ? value.appName : ''
          setNameDraft(nextName)
          setErrorMessage(null)
        }}
        onSubmit={({ value }) => {
          const nextName = typeof value.appName === 'string' ? value.appName : ''
          return commitAppName(nextName)
        }}
      />
    </div>
  )
}
