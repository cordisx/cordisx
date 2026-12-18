import { useEffect, useMemo, useRef, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import type { ChannelManagerFormOutcomeV1 } from '@cordisx/protocol/channel-manager/v7'
import type { ChannelCredentialRef } from '../launcher/channel-credential-drafts.js'
import { HostSchemaFormPage } from './host-ui/SchemaForm.js'
import { HostIcon } from './host-ui/HostIcon.js'
import {
  CHANNEL_CREDENTIAL_CONTROL_IDS,
  CHANNEL_CREDENTIAL_FIELD_ICONS,
  channelCredentialFailure,
  channelCredentialSchemaFields,
  type ChannelCredentialValues,
  channelFieldErrorsRecord,
  validateChannelCredentialValues,
} from './channel-credential-fields.js'

const TRANSIENT_SECRET_PATHS = ['secret'] as const

/** Inline Host SchemaForm fields. Stored secret bytes never enter this form. */
export function ChannelCredentialForm(props: {
  readonly account: ChannelCredentialRef
  readonly locale: string
  readonly signal: AbortSignal
  readonly apply: (secret: string) => Promise<ChannelManagerFormOutcomeV1>
  readonly onResult: (result: ChannelManagerFormOutcomeV1) => void
}) {
  const zh = props.locale.startsWith('zh')
  const initialValues: ChannelCredentialValues = useMemo(
    () => ({ appId: props.account.accountId, tenantId: props.account.tenantId, secret: '' }),
    [props.account.accountId, props.account.tenantId],
  )
  const [draft, setDraft] = useState<ChannelCredentialValues>(initialValues)
  const values = useRef<ChannelCredentialValues>({ ...initialValues })
  const submitting = useRef(false)
  const [busy, setBusy] = useState(false)
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(new Map())
  const [resetVersion, setResetVersion] = useState(0)
  const dirty = draft.secret.length > 0

  useEffect(() => {
    const clear = () => {
      values.current.secret = ''
      setDraft(current => (current.secret === '' ? current : { ...current, secret: '' }))
    }
    props.signal.addEventListener('abort', clear, { once: true })
    return () => {
      clear()
      props.signal.removeEventListener('abort', clear)
    }
  }, [props.signal])

  const clear = () => {
    values.current = { ...initialValues }
    setDraft({ ...initialValues })
    setResetVersion(value => value + 1)
    setErrors(new Map())
  }

  const save = async () => {
    if (submitting.current || props.signal.aborted) return
    const invalid = validateChannelCredentialValues(values.current, zh)
    setErrors(invalid)
    if (invalid.size) return
    submitting.current = true
    setBusy(true)
    try {
      const result = await props.apply(values.current.secret)
      if (props.signal.aborted) return
      if (result.status === 'applied') clear()
      else {
        const failure = channelCredentialFailure(result.code, zh)
        setErrors(new Map([[failure.id, failure.message]]))
      }
      props.onResult(result)
    } catch {
      if (!props.signal.aborted) props.onResult({ status: 'unavailable', code: 'HOST_FORM_UNAVAILABLE' })
    } finally {
      submitting.current = false
      if (!props.signal.aborted) setBusy(false)
    }
  }

  const fields = useMemo(
    () =>
      channelCredentialSchemaFields({
        account: props.account,
        zh,
        busy,
      }),
    [props.account, zh, busy],
  )
  const fieldErrors = useMemo(() => channelFieldErrorsRecord(errors), [errors])

  return (
    <form
      data-channel-credential-form="inline"
      onSubmit={event => {
        event.preventDefault()
        void save()
      }}
    >
      <HostSchemaFormPage
        form={{
          identity: `channel-credential-${props.account.accountId}-${resetVersion}`,
          fields,
          value: draft as unknown as Readonly<Record<string, unknown>>,
          baseline: initialValues as unknown as Readonly<Record<string, unknown>>,
          locale: props.locale,
          disabled: busy,
          fieldIcons: CHANNEL_CREDENTIAL_FIELD_ICONS,
          controlIds: CHANNEL_CREDENTIAL_CONTROL_IDS,
          fieldErrors,
          transientSecretPaths: TRANSIENT_SECRET_PATHS,
          onChange: next => {
            if (busy || submitting.current || props.signal.aborted) return
            const nextSecret = typeof next.value.secret === 'string' ? next.value.secret : ''
            if (nextSecret === values.current.secret) return
            const updated: ChannelCredentialValues = { ...values.current, secret: nextSecret }
            values.current = updated
            setDraft(updated)
            setErrors(current => {
              if (!current.has('channel-secret')) return current
              const nextErrors = new Map(current)
              nextErrors.delete('channel-secret')
              return nextErrors
            })
          },
        }}
        footer={
          <div className="cxf-form-actions">
            <span className="cxf-status">{zh ? '填写新的密钥后保存' : 'Enter a new secret to save'}</span>
            <div className="cxf-form-action-buttons">
              <Button
                type="button"
                variant="outline"
                icon={<HostIcon token="action.reset" />}
                disabled={!dirty || busy}
                onClick={clear}
              >
                {zh ? '撤销修改' : 'Undo changes'}
              </Button>
              <Button
                type="submit"
                theme="primary"
                icon={<HostIcon token="action.save" />}
                loading={busy}
                disabled={!dirty || busy}
              >
                {zh ? '保存凭据' : 'Save credentials'}
              </Button>
            </div>
          </div>
        }
      />
    </form>
  )
}
