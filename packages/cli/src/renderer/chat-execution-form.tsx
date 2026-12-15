import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import Schema from '@deepseek-ai/schemastery'
import { Button } from 'tdesign-react/es/button/index.js'
import type { ChatExecutionReadbackV1, ChatExecutionSettingsV1 } from '@cordisx/protocol/chat-execution-settings/v1'
import type { ChannelManagerFormOutcomeV1 } from '@cordisx/protocol/channel-manager/v7'
import type { SchemaFormSourceV1 } from '@cordisx/protocol/schema-form/v1'
import { parseChatExecutionSettings } from '../chat-execution-settings.js'
import { HostSchemaFormPage } from './host-ui/SchemaForm.js'
import { HostIcon } from './host-ui/HostIcon.js'
import { ChannelSettingsDraft } from './channel-settings-draft.js'
import { registerExecutionDefaultsForm } from './execution-defaults-review.js'

const fieldIcons = {
  execution: 'content.key',
  approval: 'control.check',
  workMode: 'agent.turn-control',
  effort: 'agent.reasoning',
  network: 'navigation.routes',
} as const

const choiceIcons = {
  execution: {
    inherit: 'action.follow',
    'read-only': 'content.files',
    'workspace-write': 'action.edit',
    'full-access': 'content.key',
  },
  approval: {
    inherit: 'action.follow',
    untrusted: 'status.warning',
    'on-request': 'status.pending',
    never: 'action.disable',
  },
  workMode: { inherit: 'action.follow', default: 'action.resume', plan: 'agent.reasoning' },
  network: { inherit: 'action.follow', allow: 'action.enable', deny: 'action.close' },
} as const

const choiceLabels = {
  execution: { 'workspace-write': '工作区' },
  approval: { untrusted: '不可信时', 'on-request': '按需询问' },
} as const

const PRESET_EFFORTS = [
  { value: 'inherit', en: 'Inherit', cn: '继承' },
  { value: 'low', en: 'Low', cn: '低' },
  { value: 'medium', en: 'Medium', cn: '中' },
  { value: 'high', en: 'High', cn: '高' },
  { value: 'xhigh', en: 'Extra high', cn: '超高' },
  { value: 'max', en: 'Max', cn: '最高' },
] as const

const EXTRA_EFFORT_LABELS: Readonly<Record<string, { readonly en: string; readonly cn: string }>> = {
  none: { en: 'None', cn: '关闭' },
  minimal: { en: 'Minimal', cn: '最低' },
  ultra: { en: 'Ultra', cn: '极高' },
}

const VALID_EFFORT_PATTERN = /^[a-z][a-z0-9-]{0,31}$/u

function effortChoices(zh: boolean, extras: readonly string[]) {
  const choice = (value: string, en: string, cn: string) => Schema.const(value).extra('extra', { label: zh ? cn : en })
  const seen = new Set<string>(PRESET_EFFORTS.map(item => item.value))
  const extraSchemas = extras.flatMap(value => {
    if (!VALID_EFFORT_PATTERN.test(value) || seen.has(value)) return []
    seen.add(value)
    const known = EXTRA_EFFORT_LABELS[value]
    return [choice(value, known?.en ?? value, known?.cn ?? value)]
  })
  return [
    ...PRESET_EFFORTS.map(item => choice(item.value, item.en, item.cn)),
    ...extraSchemas,
  ]
}

function schema(zh: boolean, extraEfforts: readonly string[]): SchemaFormSourceV1 {
  const choice = (value: string, en: string, cn: string) => Schema.const(value).extra('extra', { label: zh ? cn : en })
  const result = Schema.object({
    execution: Schema.union([
      choice('inherit', 'Inherit', '继承'),
      choice('read-only', 'Read only', '只读'),
      choice('workspace-write', 'Workspace write', '工作区可写'),
      choice('full-access', 'Full access', '完整访问'),
    ]).role('radio').extra('extra', { label: zh ? '执行权限' : 'Execution permissions' }),
    approval: Schema.union([
      choice('inherit', 'Inherit', '继承'),
      choice('untrusted', 'Ask for untrusted commands', '不可信命令时询问'),
      choice('on-request', 'Ask when needed', '需要时询问'),
      choice('never', 'Never ask', '不询问'),
    ]).description(
      zh
        ? '审批策略与执行范围分别设置；不询问不会扩大执行权限。'
        : 'Approval is separate from execution scope. Never ask does not grant full access.',
    ).role('radio').extra('extra', { label: zh ? '审批策略' : 'Approval policy' }),
    workMode: Schema.union([
      choice('inherit', 'Inherit', '继承'),
      choice('default', 'Execute', '执行'),
      choice('plan', 'Plan', '规划'),
    ]).role('radio').extra('extra', { label: zh ? '工作模式' : 'Work mode' }),
    effort: Schema.union(effortChoices(zh, extraEfforts)).description(
      zh
        ? '默认继承模型自身设定；若当前模型不支持所选强度，运行时将自动回退。'
        : 'Inherit the model default or choose a preferred reasoning effort level.',
    ).role('radio').extra('extra', { label: zh ? '思考强度' : 'Reasoning effort' }),
    network: Schema.union([
      choice('inherit', 'Inherit', '继承'),
      choice('allow', 'Allow', '允许'),
      choice('deny', 'Deny', '禁止'),
    ]).role('radio').extra('extra', { label: zh ? '网络访问' : 'Network access' }),
  })
  const validation = result['~standard']
  return {
    ...result,
    '~standard': {
      version: 1,
      vendor: 'schemastery',
      validate: input => {
        const value = validation.validate(input)
        if (value instanceof Promise) throw new Error('ASYNC_SCHEMA_UNSUPPORTED')
        return value.issues
          ? {
            issues: value.issues.map(issue => ({
              message: issue.message,
              ...(issue.path === undefined ? {} : { path: issue.path }),
            })),
          }
          : { value: value.value }
      },
    },
  }
}
const formValue = (settings: ChatExecutionSettingsV1): Record<string, unknown> => ({
  execution: settings.execution ?? 'inherit',
  approval: settings.approval ?? 'inherit',
  workMode: settings.workMode ?? 'inherit',
  effort: settings.effort ?? 'inherit',
  network: settings.networkAccess === undefined ? 'inherit' : settings.networkAccess ? 'allow' : 'deny',
})
const toSettings = (value: Record<string, unknown>) =>
  parseChatExecutionSettings({
    execution: value.execution,
    approval: value.approval,
    workMode: value.workMode,
    effort: value.effort,
    ...(value.network === 'inherit' ? {} : { networkAccess: value.network === 'allow' }),
  })

/** Shared Host form for ordinary profile defaults and individual native chats. */
export function ChatExecutionForm(props: {
  readonly initial: ChatExecutionReadbackV1
  readonly draft?: ChannelSettingsDraft
  readonly defaultsScope?: 'channel'
  readonly serviceOwnedDefaults?: boolean
  readonly locale: string
  readonly signal: AbortSignal
  readonly read: () => Promise<ChatExecutionReadbackV1>
  readonly save: (
    settings: ChatExecutionSettingsV1,
    revision: number,
    event?: Event,
  ) => Promise<ChatExecutionReadbackV1>
  readonly onResult: (result: ChannelManagerFormOutcomeV1) => void
}) {
  const zh = props.locale.startsWith('zh')
  const localDraft = useMemo(() => new ChannelSettingsDraft(), [])
  const draft = props.draft ?? localDraft
  draft.initialize(formValue(props.initial.settings), props.initial.revision)
  const { value, baseline, revision, conflict, formRevision } = useSyncExternalStore(draft.subscribe, draft.snapshot)
  const [readback, setReadback] = useState(props.initial)
  const [valid, setValid] = useState(true)
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)
  const polling = useRef(false)
  const readCurrent = useRef(props.read)
  readCurrent.current = props.read
  const unbindForm = useRef<(() => void) | undefined>(undefined)
  const lastTrustedEventRef = useRef<Event | undefined>(undefined)
  const untrustedInteractionRef = useRef(false)
  const pendingReviewRef = useRef<{ readonly settings: unknown; readonly expectedRevision: number } | undefined>(
    undefined,
  )
  const queuedSaveRef = useRef<{ readonly value: Record<string, unknown>; readonly event?: Event } | undefined>(
    undefined,
  )
  const captureInteraction = (event: Event) => {
    if (!event.isTrusted) {
      untrustedInteractionRef.current = true
      lastTrustedEventRef.current = undefined
      queueMicrotask(() => {
        untrustedInteractionRef.current = false
      })
      return
    }
    if (untrustedInteractionRef.current) return
    lastTrustedEventRef.current = event
    queueMicrotask(() => {
      if (lastTrustedEventRef.current === event) lastTrustedEventRef.current = undefined
    })
  }
  const extraEffortKey = [value.effort, baseline.effort]
    .filter((entry): entry is string => typeof entry === 'string' && entry !== '')
    .join('|')
  const source = useMemo(() => schema(zh, extraEffortKey ? extraEffortKey.split('|') : []), [zh, extraEffortKey])
  const dirty = JSON.stringify(value) !== JSON.stringify(baseline)
  useEffect(() => {
    if (!props.serviceOwnedDefaults) return
    let live = true
    const timer = setInterval(() => {
      if (lock.current || polling.current || props.signal.aborted) return
      polling.current = true
      void readCurrent.current().then(latest => {
        if (!live || props.signal.aborted || lock.current) return
        const previous = draft.snapshot()
        if (latest.revision <= previous.revision) return
        if (JSON.stringify(previous.value) !== JSON.stringify(previous.baseline)) {
          if (!previous.conflict) draft.markConflict()
          return
        }
        setReadback(latest)
        draft.commit(formValue(latest.settings), latest.revision)
      }).catch(() => {/* A disconnected service will be checked again on the next interval. */}).finally(() => {
        polling.current = false
      })
    }, 5_000)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [draft, props.serviceOwnedDefaults, props.signal])
  const applyValue = async (targetValue: Record<string, unknown>, event?: Event) => {
    if (props.signal.aborted) return
    const current = draft.snapshot()
    if (current.conflict || JSON.stringify(targetValue) === JSON.stringify(current.baseline)) return
    if (lock.current) {
      queuedSaveRef.current = { value: targetValue, ...(event === undefined ? {} : { event }) }
      return
    }
    const nextSettings = toSettings(targetValue)
    pendingReviewRef.current = { settings: nextSettings, expectedRevision: current.revision }
    lock.current = true
    setBusy(true)
    try {
      const latest = await props.save(nextSettings, current.revision, event)
      if (props.signal.aborted) return
      const next = formValue(latest.settings)
      setReadback(latest)
      draft.commit(next, latest.revision)
      props.onResult({ status: 'applied', code: 'SAVED' })
    } catch (error) {
      if (props.signal.aborted) return
      const code = error instanceof Error && /^[A-Z_]+$/u.test(error.message)
        ? error.message
        : 'EXECUTION_SETTINGS_UNAVAILABLE'
      if (code === 'REVISION_CONFLICT') draft.markConflict()
      props.onResult({ status: code === 'REVISION_CONFLICT' ? 'conflict' : 'rejected', code })
    } finally {
      pendingReviewRef.current = undefined
      lock.current = false
      if (!props.signal.aborted) setBusy(false)
      const queued = queuedSaveRef.current
      queuedSaveRef.current = undefined
      if (queued !== undefined && !props.signal.aborted && !draft.snapshot().conflict) {
        void applyValue(queued.value, queued.event)
      }
    }
  }
  const refresh = async () => {
    if (lock.current || props.signal.aborted) return
    lock.current = true
    setBusy(true)
    try {
      const latest = await props.read()
      if (props.signal.aborted) return
      setReadback(latest)
      draft.refresh(formValue(latest.settings), latest.revision)
    } catch {
      if (!props.signal.aborted) props.onResult({ status: 'unavailable', code: 'EXECUTION_SETTINGS_UNAVAILABLE' })
    } finally {
      lock.current = false
      if (!props.signal.aborted) setBusy(false)
    }
  }
  return (
    <form
      ref={element => {
        unbindForm.current?.()
        unbindForm.current = element && props.serviceOwnedDefaults
          ? registerExecutionDefaultsForm(element, () => {
            if (pendingReviewRef.current) return pendingReviewRef.current
            const current = draft.snapshot()
            if (current.conflict || JSON.stringify(current.value) === JSON.stringify(current.baseline)) return
            return { settings: toSettings(current.value), expectedRevision: current.revision }
          })
          : undefined
      }}
      className="cxr-channel-execution-form"
      data-chat-execution-form={props.initial.scope}
      onClickCapture={event => captureInteraction(event.nativeEvent)}
      onKeyDownCapture={event => captureInteraction(event.nativeEvent)}
      onSubmit={event => {
        event.preventDefault()
        if (valid && dirty && !conflict) void applyValue(value, event.nativeEvent)
      }}
    >
      <HostSchemaFormPage
        form={{
          identity: `chat-execution-${formRevision}`,
          schema: source,
          baseline,
          fieldIcons,
          choiceIcons,
          ...(zh ? { choiceLabels } : {}),
          value,
          locale: props.locale,
          disabled: busy,
          onChange: next => {
            draft.change(next.value)
            setValid(next.valid)
            if (next.valid && !draft.snapshot().conflict) {
              void applyValue(next.value, lastTrustedEventRef.current)
            }
          },
          onValidationChange: next => setValid(next.valid),
        }}
        footer={undefined}
      />
      {conflict
        ? (
          <div className="cxce-inline-notice cxce-conflict-bar" data-tone="warning" role="status">
            <HostIcon token="status.warning" size={15} />
            <span className="cxf-status">
              {zh ? '配置已变化，请重新读取以同步最新状态。' : 'Settings changed. Refresh to sync the latest state.'}
            </span>
            <Button
              tag="button"
              type="button"
              size="small"
              variant="outline"
              disabled={busy}
              onClick={() => void refresh()}
            >
              {zh ? '重新读取' : 'Refresh'}
            </Button>
          </div>
        )
        : readback.code === 'NATIVE_OBSERVATION_UNCONFIRMED'
        ? (
          <p className="cxce-inline-notice cxf-status" role="status">
            {zh ? '原生状态待回读确认。' : 'Native status awaiting readback.'}
          </p>
        )
        : null}
    </form>
  )
}
