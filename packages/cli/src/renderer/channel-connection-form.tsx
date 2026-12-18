import { useEffect, useMemo, useRef, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import type { ChannelManagerFormOutcomeV1 } from '@cordisx/protocol/channel-manager/v7'
import type { ChannelCredentialRef } from '../launcher/channel-credential-drafts.js'
import { HostSchemaFormPage } from './host-ui/SchemaForm.js'
import { HostIcon } from './host-ui/HostIcon.js'
import { useStandaloneDraftWarning } from './host-ui/HostFormRevision.js'
import { channelCredentialFailure, channelFieldErrorsRecord } from './channel-credential-fields.js'
import {
  CHANNEL_CONNECTION_CONTROL_IDS,
  CHANNEL_CONNECTION_FIELD_ICONS,
  channelConnectionFormFields,
  type ChannelConnectionFormValues,
  channelGroupMode,
  channelReceiveSelectors,
  validateChannelConnectionForm,
} from './channel-connection-form-fields.js'

export interface ChannelConnectionFormSnapshot {
  readonly displayName: string
  readonly selectors: readonly string[]
  readonly revision: number
  readonly serviceRevision: number
  readonly writable: boolean
  readonly credentialWritable: boolean
}

const TRANSIENT_SECRET_PATHS = ['secret'] as const

function uncertainWrite(error: unknown): boolean {
  return error instanceof Error && [
    'INDEPENDENT_HOST_RESULT_UNKNOWN',
    'channel-credential-result-unknown',
    'Service configuration write result is unknown',
  ].includes(error.message)
}

function asGroupMode(value: unknown, fallback: ChannelConnectionFormValues['groupMode']) {
  return value === 'none' || value === 'mentions' || value === 'all' ? value : fallback
}

/** One Host-owned SchemaForm shell, transient key and revision-fenced save/reset. */
export function ChannelConnectionForm(props: {
  readonly account: ChannelCredentialRef
  readonly initial: ChannelConnectionFormSnapshot
  readonly credentialsAvailable: boolean
  readonly externalStyles?: boolean
  readonly locale: string
  readonly signal: AbortSignal
  readonly read: () => Promise<ChannelConnectionFormSnapshot>
  readonly subscribe: (listener: () => void) => () => void
  readonly apply: (
    values: ChannelConnectionFormValues,
    baseline: ChannelConnectionFormSnapshot,
  ) => Promise<ChannelManagerFormOutcomeV1>
  readonly resolveTenant: (
    tenantId: string,
    baseline: ChannelConnectionFormSnapshot,
  ) => Promise<ChannelManagerFormOutcomeV1>
  readonly onResult: (result: ChannelManagerFormOutcomeV1) => void
}) {
  const zh = props.locale.startsWith('zh')
  const pendingTenant = props.account.tenantId === ''
  const formValues = (snapshot: ChannelConnectionFormSnapshot): ChannelConnectionFormValues => ({
    appId: props.account.accountId,
    tenantId: props.account.tenantId,
    secret: '',
    displayName: snapshot.displayName,
    groupMode: channelGroupMode(snapshot.selectors),
  })
  const [baselineSnapshot, setBaselineSnapshot] = useState(props.initial)
  const [baselineValues, setBaselineValues] = useState<ChannelConnectionFormValues>(() => formValues(props.initial))
  const [draft, setDraft] = useState<ChannelConnectionFormValues>(() => formValues(props.initial))
  const baseline = useRef(props.initial)
  const baselineValuesRef = useRef(baselineValues)
  const values = useRef<ChannelConnectionFormValues>({ ...baselineValues })
  const submitting = useRef(false)
  const container = useRef<HTMLFormElement>(null)
  const [busy, setBusy] = useState(false)
  const [resetVersion, setResetVersion] = useState(0)
  const [reviewRequired, setReviewRequired] = useState(false)
  const [resultUnknown, setResultUnknown] = useState(false)
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(new Map())

  const isDirty = (current: ChannelConnectionFormValues, base: ChannelConnectionFormValues) =>
    current.tenantId !== base.tenantId
    || current.secret.length > 0
    || current.displayName !== base.displayName
    || current.groupMode !== base.groupMode

  const dirty = isDirty(draft, baselineValues)
  useStandaloneDraftWarning(container, dirty)

  const adopt = (snapshot: ChannelConnectionFormSnapshot, retain: boolean) => {
    const next = formValues(snapshot)
    const prior = baselineValuesRef.current
    const nameEdited = retain && values.current.displayName !== prior.displayName
    const modeEdited = retain && values.current.groupMode !== prior.groupMode
    const tenantEdited = retain && pendingTenant && values.current.tenantId !== prior.tenantId
    const secret = retain && snapshot.credentialWritable ? values.current.secret : ''
    if (
      retain && (nameEdited || modeEdited || tenantEdited || values.current.secret.length > 0)
      && snapshot.serviceRevision !== baseline.current.serviceRevision
    ) setReviewRequired(true)
    if (!retain) setReviewRequired(false)
    const merged: ChannelConnectionFormValues = {
      ...next,
      secret,
      ...(tenantEdited ? { tenantId: values.current.tenantId } : {}),
      ...(nameEdited ? { displayName: values.current.displayName } : {}),
      ...(modeEdited ? { groupMode: values.current.groupMode } : {}),
    }
    baseline.current = snapshot
    baselineValuesRef.current = next
    values.current = merged
    setBaselineSnapshot(snapshot)
    setBaselineValues(next)
    setDraft(merged)
    if (!retain) setResetVersion(n => n + 1)
  }

  useEffect(() => {
    let sequence = 0
    let disposed = false
    const clear = () => {
      values.current.secret = ''
      setDraft(current => (current.secret === '' ? current : { ...current, secret: '' }))
    }
    const remove = props.subscribe(() => {
      if (disposed || submitting.current || props.signal.aborted) return
      const current = ++sequence
      void props.read().then(snapshot => {
        if (!disposed && !submitting.current && !props.signal.aborted && current === sequence) adopt(snapshot, true)
      }).catch(() => {})
    })
    props.signal.addEventListener('abort', clear, { once: true })
    return () => {
      disposed = true
      sequence += 1
      remove()
      clear()
      props.signal.removeEventListener('abort', clear)
    }
  }, [props.signal])

  const save = async () => {
    if (
      !isDirty(values.current, baselineValuesRef.current)
      || reviewRequired
      || resultUnknown
      || submitting.current
      || props.signal.aborted
    ) return
    const invalid = validateChannelConnectionForm(values.current, zh, pendingTenant)
    setErrors(invalid)
    if (invalid.size) return
    submitting.current = true
    setBusy(true)
    try {
      const result = await props.apply({ ...values.current }, baseline.current)
      if (props.signal.aborted) return
      if (['RESULT_UNKNOWN', 'CREDENTIAL_CLEANUP_UNAVAILABLE'].includes(result.code)) {
        setResultUnknown(true)
        return
      }
      if (result.status === 'applied') {
        if (pendingTenant) {
          props.onResult(result)
          return
        }
        values.current.secret = ''
        // Only clear the draft after the entire transaction applied.
        const committed = {
          ...baseline.current,
          displayName: values.current.displayName.trim(),
          selectors: channelReceiveSelectors(values.current.groupMode),
        }
        adopt(committed, false)
        try {
          const snapshot = await props.read()
          if (!props.signal.aborted) adopt(snapshot, false)
        } catch { /* Applied remains a real receipt even if refresh is unavailable. */ }
      } else if (result.status === 'conflict') {
        setReviewRequired(true)
        try {
          const snapshot = await props.read()
          if (!props.signal.aborted) adopt(snapshot, true)
        } catch { /* Retain the form and fence until a supported read succeeds. */ }
      } else if (values.current.secret || pendingTenant) {
        const failure = channelCredentialFailure(result.code, zh)
        setErrors(new Map([[pendingTenant ? 'channel-tenantId' : failure.id, failure.message]]))
      }
      if (!props.signal.aborted) props.onResult(result)
    } catch (error) {
      if (!props.signal.aborted) {
        if (uncertainWrite(error)) setResultUnknown(true)
        else props.onResult({ status: 'unavailable', code: 'CONNECTION_CONFIGURATION_FAILED' })
      }
    } finally {
      submitting.current = false
      if (!props.signal.aborted) setBusy(false)
    }
  }

  const review = async () => {
    if (resultUnknown || submitting.current || props.signal.aborted) return
    submitting.current = true
    setBusy(true)
    try {
      const snapshot = await props.read()
      if (props.signal.aborted) return
      adopt(snapshot, true)
      setReviewRequired(false)
    } catch {
      if (!props.signal.aborted) props.onResult({ status: 'unavailable', code: 'CONNECTION_CONFIGURATION_FAILED' })
    } finally {
      submitting.current = false
      if (!props.signal.aborted) setBusy(false)
    }
  }

  const retryTenant = async () => {
    if (reviewRequired || resultUnknown || submitting.current || props.signal.aborted) return
    submitting.current = true
    setBusy(true)
    try {
      const result = await props.resolveTenant('', baseline.current)
      if (props.signal.aborted) return
      if (['RESULT_UNKNOWN', 'CREDENTIAL_CLEANUP_UNAVAILABLE'].includes(result.code)) {
        setResultUnknown(true)
        return
      }
      if (result.status !== 'applied') {
        const failure = channelCredentialFailure(result.code, zh)
        setErrors(new Map([['channel-tenantId', failure.message]]))
      }
      props.onResult(result)
    } catch (error) {
      if (!props.signal.aborted) {
        if (uncertainWrite(error)) setResultUnknown(true)
        else props.onResult({ status: 'unavailable', code: 'TENANT_DISCOVERY_FAILED' })
      }
    } finally {
      submitting.current = false
      if (!props.signal.aborted) setBusy(false)
    }
  }

  const fields = useMemo(
    () =>
      channelConnectionFormFields({
        account: props.account,
        zh,
        busy,
        writable: baselineSnapshot.writable,
        credentialWritable: baselineSnapshot.credentialWritable,
        credentialsAvailable: props.credentialsAvailable,
      }),
    [
      props.account,
      props.credentialsAvailable,
      zh,
      busy,
      baselineSnapshot.writable,
      baselineSnapshot.credentialWritable,
    ],
  )
  const fieldErrors = useMemo(() => channelFieldErrorsRecord(errors), [errors])

  const pendingTenantNotice = pendingTenant
    ? (
      <p className="cxf-help">
        {zh
          ? '自动查询需要在应用的权限管理中开通 tenant:tenant:readonly，发布并等待必要的审核。'
          : 'For automatic lookup, enable tenant:tenant:readonly in application permissions, publish and wait for any required approval. '}
        {' '}
        <a
          href={`https://${props.account.adapterId === 'lark' ? 'open.larksuite.com' : 'open.feishu.cn'}/app/${
            encodeURIComponent(props.account.accountId)
          }/auth?q=tenant%3Atenant%3Areadonly`}
          target="_blank"
          rel="noopener noreferrer"
        >
          {zh ? '打开应用权限管理' : 'Open application permissions'}
        </a>
      </p>
    )
    : undefined

  return (
    <form
      ref={container}
      data-channel-connection-form="inline"
      onSubmit={event => {
        event.preventDefault()
        void save()
      }}
    >
      <HostSchemaFormPage
        externalStyles={props.externalStyles === true}
        toolbar={pendingTenant && !props.credentialsAvailable ? pendingTenantNotice : undefined}
        form={{
          identity: `channel-connection-${props.account.accountId}-${resetVersion}`,
          fields,
          value: draft as unknown as Readonly<Record<string, unknown>>,
          baseline: baselineValues as unknown as Readonly<Record<string, unknown>>,
          locale: props.locale,
          disabled: busy,
          fieldIcons: CHANNEL_CONNECTION_FIELD_ICONS,
          controlIds: CHANNEL_CONNECTION_CONTROL_IDS,
          fieldErrors,
          transientSecretPaths: TRANSIENT_SECRET_PATHS,
          ...(pendingTenant && props.credentialsAvailable && pendingTenantNotice !== undefined
            ? { renderGroupLead: { credentials: pendingTenantNotice } }
            : {}),
          onChange: next => {
            if (busy || submitting.current || props.signal.aborted) return
            const previous = values.current
            const updated: ChannelConnectionFormValues = {
              appId: previous.appId,
              tenantId: pendingTenant && typeof next.value.tenantId === 'string'
                ? next.value.tenantId
                : previous.tenantId,
              secret: !pendingTenant && typeof next.value.secret === 'string'
                ? next.value.secret
                : previous.secret,
              displayName: !pendingTenant && typeof next.value.displayName === 'string'
                ? next.value.displayName
                : previous.displayName,
              groupMode: !pendingTenant
                ? asGroupMode(next.value.groupMode, previous.groupMode)
                : previous.groupMode,
            }
            const changedKeys: (keyof ChannelConnectionFormValues)[] = []
            for (const key of ['tenantId', 'secret', 'displayName', 'groupMode'] as const) {
              if (updated[key] !== previous[key]) changedKeys.push(key)
            }
            values.current = updated
            setDraft(updated)
            if (changedKeys.length > 0) {
              setErrors(current => {
                if (current.size === 0) return current
                const nextErrors = new Map(current)
                for (const key of changedKeys) nextErrors.delete(`channel-${key}`)
                return nextErrors
              })
            }
          },
        }}
        footer={
          <div className="cxf-form-actions">
            <span className="cxf-status">
              {resultUnknown
                ? (zh
                  ? '保存结果未确认。请重新打开管理页，核对已保存的配置后再操作。'
                  : 'The save result is unknown. Reopen the manager and check the saved configuration before continuing.')
                : reviewRequired
                ? (zh
                  ? '配置已更新，草稿已保留。请核对最新配置后继续。'
                  : 'Configuration changed. Your draft was kept; review the latest values before saving.')
                : pendingTenant
                ? (zh
                  ? '租户待识别；识别后连接才会启动。'
                  : 'Tenant identification is pending; the connection starts after identification.')
                : ''}
            </span>
            <div className="cxf-form-action-buttons">
              {reviewRequired && !resultUnknown && (
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void review()}
                >
                  {zh ? '使用最新版本' : 'Use latest version'}
                </Button>
              )}
              {pendingTenant && (
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy || reviewRequired || resultUnknown || !baselineSnapshot.writable}
                  onClick={() => void retryTenant()}
                >
                  {zh ? '重试自动查询' : 'Retry automatic lookup'}
                </Button>
              )}
              <Button
                type="button"
                variant="outline"
                icon={<HostIcon token="action.reset" />}
                disabled={!dirty || busy}
                onClick={() => {
                  adopt(baseline.current, false)
                  setErrors(new Map())
                }}
              >
                {zh ? '撤销修改' : 'Undo changes'}
              </Button>
              <Button
                type="submit"
                theme="primary"
                icon={<HostIcon token="action.save" />}
                loading={busy}
                disabled={!dirty || busy || reviewRequired || resultUnknown || !baselineSnapshot.writable}
              >
                {pendingTenant ? (zh ? '保存租户 ID' : 'Save tenant ID') : (zh ? '保存' : 'Save')}
              </Button>
            </div>
          </div>
        }
      />
    </form>
  )
}
