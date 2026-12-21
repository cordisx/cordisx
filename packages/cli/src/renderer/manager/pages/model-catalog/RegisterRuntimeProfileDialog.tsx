import { type FormEvent, useEffect, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import { Input } from 'tdesign-react/es/input/index.js'
import { Select } from 'tdesign-react/es/select/index.js'
import type { RuntimeProfileDataMode } from '../../../../quota/types.js'
import { HostDialog } from '../../../host-ui/HostDialog.js'

export function RegisterRuntimeProfileDialog({
  open,
  locale,
  onClose,
  onCreated,
}: {
  readonly open: boolean
  readonly locale: string
  readonly onClose: () => void
  readonly onCreated: () => void
}) {
  const zh = locale.toLowerCase().startsWith('zh')
  const [displayName, setDisplayName] = useState('')
  const [profileId, setProfileId] = useState('')
  const [dataMode, setDataMode] = useState<RuntimeProfileDataMode>('host-isolated')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)

  useEffect(() => {
    if (!open) return
    setError(undefined)
  }, [open])

  const resetAndClose = () => {
    setDisplayName('')
    setProfileId('')
    setDataMode('host-isolated')
    setError(undefined)
    onClose()
  }

  const handleSubmit = async (event?: FormEvent) => {
    event?.preventDefault()
    const trimmedName = displayName.trim()
    const trimmedId = profileId.trim().toLowerCase()
    if (!trimmedName || !trimmedId) {
      setError(zh ? '请填写显示名称和 Profile ID' : 'Display name and profile ID are required')
      return
    }
    const fetchFn = typeof fetch === 'function' ? fetch : undefined
    if (!fetchFn) return
    setSubmitting(true)
    setError(undefined)
    try {
      const res = await fetchFn('/api/runtime-profiles', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          runtime: 'codex',
          id: trimmedId,
          displayName: trimmedName,
          dataMode,
        }),
      })
      const payload = await res.json().catch(() => ({})) as { readonly error?: string; readonly message?: string }
      if (!res.ok) {
        setError(payload.message ?? payload.error ?? `HTTP ${res.status}`)
        return
      }
      resetAndClose()
      onCreated()
    } catch {
      setError(zh ? '注册请求失败，请稍后重试' : 'Failed to register profile')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <HostDialog
      open={open}
      title={zh ? '注册运行时账号' : 'Register runtime account'}
      description={zh
        ? '新增一个 Codex 账号 Profile，可使用独立目录隔离登录态或共享本机配置。'
        : 'Add a Codex account profile using isolated storage or shared local config.'}
      width="small"
      onClose={resetAndClose}
      data-register-profile-dialog="true"
      actions={
        <>
          <Button tag="button" variant="outline" disabled={submitting} onClick={resetAndClose}>
            {zh ? '取消' : 'Cancel'}
          </Button>
          <Button
            tag="button"
            theme="primary"
            loading={submitting}
            data-profile-create-submit="true"
            onClick={() => void handleSubmit()}
          >
            {zh ? '注册' : 'Register'}
          </Button>
        </>
      }
    >
      <form
        className="cxms-profile-dialog-form"
        data-register-profile-form="true"
        onSubmit={e => void handleSubmit(e)}
      >
        <label className="cxms-profile-field">
          <span>{zh ? '显示名称' : 'Display name'}</span>
          <Input
            value={displayName}
            placeholder={zh ? '例如：工作账号' : 'e.g. Work account'}
            data-profile-display-name="true"
            onChange={value => setDisplayName(String(value))}
          />
        </label>
        <label className="cxms-profile-field">
          <span>{zh ? 'Profile ID (slug)' : 'Profile ID (slug)'}</span>
          <Input
            value={profileId}
            placeholder="work"
            data-profile-id-input="true"
            onChange={value => setProfileId(String(value))}
          />
        </label>
        <label className="cxms-profile-field">
          <span>{zh ? '数据模式' : 'Data mode'}</span>
          <Select
            value={dataMode}
            options={[
              { label: zh ? '隔离账号 (host-isolated)' : 'Isolated (host-isolated)', value: 'host-isolated' },
              { label: zh ? '共享本机 (shared)' : 'Shared (shared)', value: 'shared' },
            ]}
            onChange={value => setDataMode(value === 'shared' ? 'shared' : 'host-isolated')}
          />
        </label>
        {error ? <p className="cxms-profile-error" role="alert">{error}</p> : null}
      </form>
    </HostDialog>
  )
}
