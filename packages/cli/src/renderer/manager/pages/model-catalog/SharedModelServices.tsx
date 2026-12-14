import type { SchemaFormOptionsV1 } from '@cordisx/protocol/schema-form/v1'
import Schema from '@deepseek-ai/schemastery'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import type { CordisXConfigFormIcon } from '../../../../contracts.js'
import type {
  ModelServiceInput,
  ModelServiceProtocol,
  ModelServicesClient,
  ModelServiceView,
} from '../../../../model-service-contracts.js'
import { HostIcon } from '../../../host-ui/HostIcon.js'
import { HostSchemaFormPage, schemaFormSnapshot } from '../../../host-ui/SchemaForm.js'
import { managerCopy } from '../../../ui-copy.js'
import {
  SharedServiceAdvanced,
  sharedServiceAdvancedDraft,
  sharedServiceAdvancedInput,
  validSharedServiceAdvanced,
} from './SharedServiceAdvanced.js'
import { inputOf, useSharedModelServicesController } from './useSharedModelServices.js'

/**
 * The top-level `model-service` declarations in the CordisX home config: one
 * list for both apps. CordisX writes them into Codex and Claude when it starts
 * them, so a change applies on the next launch.
 */

interface Draft extends Record<string, unknown> {
  id: string
  displayName: string
  baseUrl: string
  forCodex: boolean
  forClaude: boolean
  forOpenAIChat: boolean
  forGemini: boolean
  agyProtocol: string
  dshProtocol: string
  sharedModels: string
  codexModels: string
  claudeModels: string
  agyModels: string
  dshModels: string
  apiKey: string
  enabled: boolean
}

const SERVICE_ID = /^[a-z0-9][a-z0-9._-]{0,95}$/u
const VISIBLE_TEXT = /^[^\u0000-\u001f\u007f]*\S[^\u0000-\u001f\u007f]*$/u

function draftOf(service: ModelServiceView | undefined): Draft {
  return {
    id: service?.id ?? '',
    displayName: service?.displayName ?? '',
    baseUrl: service?.baseUrl ?? '',
    forCodex: service?.protocols.includes('openai-responses') ?? false,
    forClaude: service?.protocols.includes('anthropic-messages') ?? false,
    forOpenAIChat: service?.protocols.includes('openai-completions') ?? false,
    forGemini: service?.protocols.includes('google-generative-ai') ?? false,
    agyProtocol: service?.runtimeProtocols?.agy ?? 'auto',
    dshProtocol: service?.runtimeProtocols?.dsh ?? 'auto',
    sharedModels: service?.sharedModels?.join(', ') ?? '',
    codexModels: service?.codexModels.join(', ') ?? '',
    claudeModels: service?.claudeModels.join(', ') ?? '',
    agyModels: service?.agyModels?.join(', ') ?? '',
    dshModels: service?.dshModels?.join(', ') ?? '',
    apiKey: '',
    enabled: service?.enabled ?? true,
  }
}

const ids = (value: string): string[] => value.split(/[,\n]/u).map(item => item.trim()).filter(Boolean)

export { inputOf }

function inputFromDraft(draft: Draft): ModelServiceInput {
  const protocols: ModelServiceProtocol[] = []
  if (draft.forCodex) protocols.push('openai-responses')
  if (draft.forClaude) protocols.push('anthropic-messages')
  if (draft.forOpenAIChat) protocols.push('openai-completions')
  if (draft.forGemini) protocols.push('google-generative-ai')
  const runtimeProtocols: NonNullable<ModelServiceInput['runtimeProtocols']> = {
    ...(protocols.includes(draft.agyProtocol as ModelServiceProtocol)
      ? { agy: draft.agyProtocol as ModelServiceProtocol }
      : {}),
    ...(protocols.includes(draft.dshProtocol as ModelServiceProtocol)
      ? { dsh: draft.dshProtocol as ModelServiceProtocol }
      : {}),
  }
  return {
    id: draft.id.trim(),
    displayName: draft.displayName.trim(),
    baseUrl: draft.baseUrl.trim(),
    protocols,
    runtimeProtocols,
    codexModels: draft.forCodex ? ids(draft.codexModels) : [],
    claudeModels: draft.forClaude ? ids(draft.claudeModels) : [],
    sharedModels: ids(draft.sharedModels),
    agyModels: draft.forGemini || draft.forOpenAIChat ? ids(draft.agyModels) : [],
    dshModels: ids(draft.dshModels),
    enabled: draft.enabled,
    ...(draft.apiKey.trim() === '' ? {} : { apiKey: draft.apiKey.trim() }),
  }
}

function validDraft(draft: Draft): boolean {
  let https = false
  try {
    const url = new URL(draft.baseUrl.trim())
    https = url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash
  } catch { /* An incomplete URL is ordinary form state. */ }
  return SERVICE_ID.test(draft.id.trim()) && VISIBLE_TEXT.test(draft.displayName) && https
    && (draft.forCodex || draft.forClaude || draft.forOpenAIChat || draft.forGemini)
}

function serviceSchema(locale: string, draft: Draft, creating: boolean) {
  const t = (key: Parameters<typeof managerCopy>[1]) => managerCopy(locale, key)
  const field = (text: string, icon: CordisXConfigFormIcon, description?: string) => ({
    label: text,
    ...(description === undefined ? {} : { description }),
    cordisxForm: { icon },
  })
  const protocolChoice = (value: string, label: string) => Schema.const(value).extra('extra', { label })
  const available = [
    ...(draft.forCodex ? ['openai-responses'] : []),
    ...(draft.forClaude ? ['anthropic-messages'] : []),
    ...(draft.forOpenAIChat ? ['openai-completions'] : []),
    ...(draft.forGemini ? ['google-generative-ai'] : []),
  ]
  const protocolSchema = (values: readonly string[]) =>
    Schema.union([
      protocolChoice('auto', t('catalog.sharedServiceProtocolAuto')),
      ...values.map(value => protocolChoice(value, value)),
    ])
  return Schema.object({
    ...(creating
      ? {
        id: Schema.string().required().min(1).max(96).pattern(SERVICE_ID)
          .extra('extra', field(t('catalog.sharedServiceId'), 'host:key')),
      }
      : {}),
    displayName: Schema.string().required().min(1).max(200).pattern(VISIBLE_TEXT)
      .extra('extra', field(t('catalog.title'), 'host:tags')),
    baseUrl: Schema.string().required().min(1).max(2048).role('url')
      .extra('extra', field(t('catalog.endpoint'), 'host:info')),
    sharedModels: Schema.string().max(16_384).default('')
      .extra(
        'extra',
        field(t('catalog.sharedServiceSharedModels'), 'host:files', t('catalog.sharedServiceSharedModelsHint')),
      ),
    forCodex: Schema.boolean().role('switch').extra(
      'extra',
      field(t('catalog.sharedServiceForCodex'), 'host:settings'),
    ),
    ...(draft.forCodex
      ? {
        codexModels: Schema.string().max(16_384).default('')
          .extra(
            'extra',
            field(t('catalog.sharedServiceCodexModels'), 'host:files', t('catalog.sharedServiceModelsHint')),
          ),
      }
      : {}),
    forClaude: Schema.boolean().role('switch')
      .extra('extra', field(t('catalog.sharedServiceForClaude'), 'host:settings')),
    ...(draft.forClaude
      ? {
        claudeModels: Schema.string().max(16_384).default('')
          .extra(
            'extra',
            field(t('catalog.sharedServiceClaudeModels'), 'host:files', t('catalog.sharedServiceModelsHint')),
          ),
      }
      : {}),
    forOpenAIChat: Schema.boolean().role('switch')
      .extra('extra', field(t('catalog.sharedServiceOpenAIChat'), 'host:settings')),
    forGemini: Schema.boolean().role('switch')
      .extra('extra', field(t('catalog.sharedServiceGemini'), 'host:settings')),
    ...(draft.forGemini || draft.forOpenAIChat
      ? {
        agyProtocol: protocolSchema(
          available.filter(value => value === 'google-generative-ai' || value === 'openai-completions'),
        ).extra('extra', field(t('catalog.sharedServiceAgyProtocol'), 'host:settings')),
      }
      : {}),
    ...(draft.forGemini || draft.forOpenAIChat
      ? {
        agyModels: Schema.string().max(16_384).default('')
          .extra(
            'extra',
            field(t('catalog.sharedServiceAgyModels'), 'host:files', t('catalog.sharedServiceOverrideHint')),
          ),
      }
      : {}),
    dshModels: Schema.string().max(16_384).default('')
      .extra('extra', field(t('catalog.sharedServiceDshModels'), 'host:files', t('catalog.sharedServiceOverrideHint'))),
    ...(available.length
      ? {
        dshProtocol: protocolSchema(available)
          .extra('extra', field(t('catalog.sharedServiceDshProtocol'), 'host:settings')),
      }
      : {}),
    apiKey: Schema.string().max(16_384).default('').role('password')
      .extra(
        'extra',
        field(t('catalog.sharedServiceKey'), 'host:key', creating ? undefined : t('catalog.sharedServiceKeyKeep')),
      ),
    enabled: Schema.boolean().role('switch').extra('extra', field(t('catalog.sharedServiceEnabled'), 'host:save')),
  }) as unknown as SchemaFormOptionsV1['schema']
}

export function ServiceEditor({ service, locale, save, close, canSave, showHeading = true }: {
  readonly service: ModelServiceView | undefined
  readonly locale: string
  readonly save: (input: ModelServiceInput) => Promise<string | undefined>
  readonly close: () => void
  readonly canSave: boolean
  readonly showHeading?: boolean
}) {
  const t = (key: Parameters<typeof managerCopy>[1]) => managerCopy(locale, key)
  const creating = service === undefined
  const [draft, setDraft] = useState<Draft>(() => draftOf(service))
  const [advanced, setAdvanced] = useState(() => sharedServiceAdvancedDraft(service))
  const editor = useRef<HTMLElement>(null)
  const initial = useRef({ draft: JSON.stringify(draft), advanced: JSON.stringify(advanced) })
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | undefined>()
  const dirty = initial.current.draft !== JSON.stringify(draft) || initial.current.advanced !== JSON.stringify(advanced)
  useEffect(() => {
    const view = editor.current?.closest('[data-manager-surface="standalone"]')?.ownerDocument.defaultView
    if (!dirty || !view) return
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    view.addEventListener('beforeunload', warn)
    return () => view.removeEventListener('beforeunload', warn)
  }, [dirty])
  const schema = useMemo(() => serviceSchema(locale, draft, creating), [
    locale,
    creating,
    draft.forCodex,
    draft.forClaude,
    draft.forOpenAIChat,
    draft.forGemini,
  ])
  const valid = schemaFormSnapshot(schema, draft, locale).valid && validDraft(draft)
    && validSharedServiceAdvanced(advanced)
  const mounted = useRef(true)
  useEffect(() => () => {
    mounted.current = false
  }, [])
  const submit = async () => {
    if (busy || !valid || !canSave) return
    setBusy(true)
    setFailure(undefined)
    const error = await save({ ...inputFromDraft(draft), ...sharedServiceAdvancedInput(advanced, service) })
    if (!mounted.current) return
    setBusy(false)
    if (error === undefined) close()
    else setFailure(error)
  }
  useEffect(() => {
    const doc = editor.current?.ownerDocument
    if (!doc) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || busy) return
      const target = event.target as { closest?: (selector: string) => Element | null } | null
      if (typeof target?.closest === 'function' && target.closest('[role="listbox"], [role="menu"], [role="dialog"]')) {
        return
      }
      event.preventDefault()
      close()
    }
    doc.addEventListener('keydown', onKeyDown)
    return () => doc.removeEventListener('keydown', onKeyDown)
  }, [busy, close])
  return (
    <section
      ref={editor}
      className="cxmc-editor"
      aria-label={t(creating ? 'catalog.sharedServiceAdd' : 'catalog.sharedServiceEdit')}
    >
      {showHeading ? <h3>{t(creating ? 'catalog.sharedServiceAdd' : 'catalog.sharedServiceEdit')}</h3> : null}
      <HostSchemaFormPage
        form={{
          identity: `shared-model-service:${service?.id ?? 'new'}`,
          schema,
          value: draft,
          locale,
          disabled: busy,
          onChange: ({ value }) => setDraft(value as Draft),
        }}
        footer={
          <div className="cxf-form-action-buttons cxmc-editor-actions">
            <Button tag="button" variant="outline" disabled={busy} onClick={close}>{t('catalog.cancel')}</Button>
            <Button
              tag="button"
              theme="primary"
              loading={busy}
              disabled={!valid || !canSave}
              onClick={() => void submit()}
            >
              {t('catalog.save')}
            </Button>
          </div>
        }
      >
        {draft.forCodex
          ? (
            <SharedServiceAdvanced
              draft={advanced}
              service={service}
              locale={locale}
              disabled={busy}
              onChange={setAdvanced}
            />
          )
          : null}
        {!validDraft(draft) && (draft.id !== '' || draft.baseUrl !== '')
          ? <p role="status">{t('catalog.sharedServiceInvalid')}</p>
          : null}
        {failure === undefined ? null : <p role="status">{failure}</p>}
      </HostSchemaFormPage>
    </section>
  )
}

export function ServiceEditorSubPage({ service, locale, save, close, canSave, showHeaderBar = true }: {
  readonly service: ModelServiceView | undefined
  readonly locale: string
  readonly save: (input: ModelServiceInput) => Promise<string | undefined>
  readonly close: () => void
  readonly canSave: boolean
  readonly showHeaderBar?: boolean
}) {
  const t = (key: Parameters<typeof managerCopy>[1]) => managerCopy(locale, key)
  const zh = locale.toLowerCase().startsWith('zh')
  const creating = service === undefined
  const heading = creating
    ? t('catalog.sharedServiceAdd')
    : zh
    ? `编辑服务 · ${service.displayName}`
    : `Edit service · ${service.displayName}`
  const backLabel = zh ? '返回模型服务' : 'Back to model services'
  return (
    <section
      className="cxr-page cxms-service-editor-page"
      data-model-service-editor-page={creating ? 'create' : 'edit'}
    >
      {showHeaderBar
        ? (
          <header className="cxms-subpage-bar">
            <button type="button" className="cxms-subpage-back" onClick={close}>
              <HostIcon token="back" />
              <span>{backLabel}</span>
            </button>
            <h2 className="cxms-subpage-title">{heading}</h2>
          </header>
        )
        : null}
      <ServiceEditor
        service={service}
        locale={locale}
        save={save}
        close={close}
        canSave={canSave}
        showHeading={false}
      />
    </section>
  )
}

export function SharedModelServices({
  client,
  locale,
  showWhenEmpty = false,
  reconcile = false,
  onAvailabilityChange,
}: {
  readonly client: ModelServicesClient | undefined
  readonly locale: string
  readonly showWhenEmpty?: boolean
  readonly reconcile?: boolean
  readonly onAvailabilityChange?: (available: boolean) => void
}) {
  const t = (key: Parameters<typeof managerCopy>[1]) => managerCopy(locale, key)
  const controller = useSharedModelServicesController({
    client,
    locale,
    reconcile,
    onAvailabilityChange,
  })
  const {
    available,
    okState,
    services,
    canMutate,
    readUnavailable,
    notice,
    setNotice,
    editing,
    editingService,
    changeEditing,
    reload,
    write,
    saveOne,
  } = controller
  if (okState === undefined || !available && editing === undefined) return null
  if (!showWhenEmpty && services.length === 0 && editing === undefined) return null

  return (
    <section className="cxms-shared" aria-label={t('catalog.sharedServices')} data-shared-model-services="true">
      <header className="cxms-shared-header">
        <div>
          <h3>{t('catalog.sharedServices')}</h3>
        </div>
        {editing === undefined
          ? (
            <Button
              tag="button"
              variant="outline"
              disabled={!canMutate}
              onClick={() => changeEditing({ base: okState })}
            >
              {t('catalog.sharedServiceAdd')}
            </Button>
          )
          : null}
      </header>
      {readUnavailable || !available
        ? (
          <div role="status" className="cxms-shared-notice">
            {t('catalog.sharedServiceReadUnavailable')}
            {available
              ? (
                <Button tag="button" variant="text" onClick={() => void reload()}>
                  {t('catalog.sharedServiceRetryRead')}
                </Button>
              )
              : null}
          </div>
        )
        : null}
      {available && !readUnavailable && client?.modelServicesWritable === false
        ? <p role="status" className="cxms-shared-notice">{t('catalog.sharedServicesReadOnly')}</p>
        : null}
      {notice === undefined ? null : <p role="status" className="cxms-shared-notice">{notice}</p>}
      {editing === undefined
        ? null
        : (
          <ServiceEditor
            key={editing.id ?? 'new'}
            service={editingService}
            locale={locale}
            save={saveOne}
            close={() => changeEditing(undefined)}
            canSave={canMutate}
          />
        )}
      {services.length === 0
        ? <p className="cxms-shared-empty">{t('catalog.sharedServicesEmpty')}</p>
        : (
          <ul className="cxms-shared-list">
            {services.map(service => (
              <li key={service.id} data-shared-model-service={service.id} data-enabled={service.enabled}>
                <div className="cxms-shared-main">
                  <strong>{service.displayName}</strong>
                  <code>{service.id}</code>
                  <span className="cxms-shared-endpoint">{service.baseUrl}</span>
                </div>
                <div className="cxms-shared-tags">
                  {service.protocols.includes('openai-responses')
                    ? <span>Codex · {service.codexModels.length}</span>
                    : null}
                  {service.protocols.includes('anthropic-messages')
                    ? <span>Claude · {service.claudeModels.length}</span>
                    : null}
                  <span data-key={service.keyConfigured ? 'set' : 'missing'}>
                    {t(service.keyConfigured ? 'catalog.sharedServiceKeySet' : 'catalog.sharedServiceKeyMissing')}
                  </span>
                  {service.enabled ? null : <span>{t('catalog.sharedServiceDisabled')}</span>}
                </div>
                <div className="cxms-shared-actions">
                  <Button
                    tag="button"
                    variant="text"
                    aria-label={`${t('catalog.sharedServiceEdit')} ${service.displayName}`}
                    disabled={!canMutate || editing !== undefined}
                    onClick={() =>
                      changeEditing({ id: service.id, base: okState })}
                  >
                    {t('catalog.sharedServiceEditShort')}
                  </Button>
                  <Button
                    tag="button"
                    variant="text"
                    theme="danger"
                    disabled={!canMutate || editing !== undefined}
                    onClick={() =>
                      void write(
                        services.filter(item =>
                          item.id !== service.id
                        ).map(inputOf),
                        okState.revision,
                      ).then(error => {
                        if (error !== undefined) setNotice(error)
                      })}
                  >
                    {t('catalog.sharedServiceDelete')}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
    </section>
  )
}
