import { useMemo, useRef, useState, useSyncExternalStore } from 'react'
import Schema from '@deepseek-ai/schemastery'
import { Button } from 'tdesign-react/es/button/index.js'
import type { SchemaFormSourceV1 } from '@cordisx/protocol/schema-form/v1'
import type { ChannelManagerFormOutcomeV1 } from '@cordisx/protocol/channel-manager/v7'
import { HostSchemaFormPage } from './host-ui/SchemaForm.js'
import { HostIcon } from './host-ui/HostIcon.js'
import { hasExternalHostStyles } from './host-ui/tdesign-styles.js'
import { ChannelSettingsDraft } from './channel-settings-draft.js'
import { registerChannelTaskDefaultsForm } from './channel-task-defaults-review.js'
import { PermissionRuleCard, ScopeRuleCard } from './channel-task-rule-cards.js'
import chatExecutionCss from './manager/manager-chat-execution.css?inline'

declare const __CORDISX_STANDALONE_EXTERNAL_STYLES__: boolean | undefined

const INLINE_CHAT_EXECUTION_CSS = typeof __CORDISX_STANDALONE_EXTERNAL_STYLES__ !== 'undefined'
    && __CORDISX_STANDALONE_EXTERNAL_STYLES__
  ? ''
  : chatExecutionCss
import {
  type ChannelTaskConfig,
  type ChannelTaskPatch,
  parseChannelTaskConfig,
  parseChannelTaskPatch,
} from '../launcher/channel-task-config.js'

export interface ChannelTaskFormReadback {
  revision: number
  config?: ChannelTaskConfig
  settings?: ChannelTaskPatch
  globalRuntime?: string
  globalRuntimeUnavailable?: boolean
  projects?: readonly { projectId: string; name: string }[]
  projectAvailability?: 'available' | 'unavailable'
  runtimes?: readonly { id: string; status?: string; providers: ChannelTaskFormReadback['providers'] }[]
  providers: readonly {
    providerId: string
    title: string
    models: readonly {
      id: string
      label?: string
      reasoningCapabilities?: { efforts: readonly string[] }
      supportsFastMode?: boolean
    }[]
  }[]
}
function runtimeProviders(readback: ChannelTaskFormReadback, runtime: unknown) {
  const id = typeof runtime === 'string' && runtime
    ? runtime
    : readback.config
    ? readback.globalRuntimeUnavailable ? '' : readback.globalRuntime ?? 'codex'
    : 'codex'
  return readback.runtimes?.find(item => item.id === id)?.providers ?? (id === 'codex' ? readback.providers : [])
}
function taskSchema(
  readback: ChannelTaskFormReadback,
  zh: boolean,
  value: Readonly<Record<string, unknown>>,
): SchemaFormSourceV1 {
  const label = (schema: Schema, cn: string, en: string) => schema.extra('extra', { label: zh ? cn : en })
  const choice = (value: string, name: string) => Schema.const(value).extra('extra', { label: name })
  const availableRuntimes = readback.runtimes?.filter(runtime => runtime.status !== 'unavailable') ?? []
  const runtimeRows = availableRuntimes.length ? availableRuntimes : [{ id: 'codex', providers: readback.providers }]
  const runtimeName = (runtime: string) =>
    ({ codex: 'Codex', agy: 'Antigravity', dsh: 'DeepSeek Harness', 'claude-code': 'Claude Code' })[runtime] ?? runtime
  const runtimeChoices = runtimeRows.map(runtime => choice(runtime.id, runtimeName(runtime.id)))
  const providersById = new Map<string, ChannelTaskFormReadback['providers'][number]>()
  for (const runtime of runtimeRows) {
    for (const provider of runtime.providers) {
      const previous = providersById.get(provider.providerId)
      providersById.set(
        provider.providerId,
        previous
          ? {
            ...previous,
            models: [
              ...new Map([...previous.models, ...provider.models].map(model => [model.id, model] as const)).values(),
            ],
          }
          : provider,
      )
    }
  }
  const providers = [...providersById.values()]
  const effortValues = [
    'inherit',
    ...new Set(
      providers.flatMap(provider => provider.models.flatMap(model => model.reasoningCapabilities?.efforts ?? [])),
    ),
  ]
  const effortLabel = (effort: string) =>
    zh
      ? ({
        inherit: '继承',
        none: '关闭',
        minimal: '最低',
        low: '低',
        medium: '中',
        high: '高',
        xhigh: '超高',
        max: '最高',
        ultra: '极高',
      } as Record<string, string>)[effort] ?? effort
      : effort
  const modelFields = (selection: Record<string, unknown>, inherited: boolean) => {
    const selectedProviders = runtimeProviders(readback, selection.runtime)
    const provider = selectedProviders.find(provider => provider.providerId === selection.providerId)
    const models = provider?.models ?? []
    const selected = models.find(model => model.id === selection.model)
    const efforts = selected?.reasoningCapabilities?.efforts ?? (inherited && !selected ? effortValues.slice(1) : [])
    const union = (choices: Schema[]) =>
      Schema.union(choices.length ? choices : [choice('', zh ? '无可用项' : 'Unavailable')])
    return {
      runtime: label(
        union([...(inherited ? [choice('', zh ? '继承' : 'Inherit')] : []), ...runtimeChoices])
          .disabled(!readback.config && !inherited)
          .description(
            readback.globalRuntimeUnavailable && inherited
              ? zh
                ? '全局默认运行时无效。请选择频道运行时，或修复全局配置。'
                : 'Global default runtime is invalid. Select a Channel runtime, or fix the global configuration.'
              : zh
              ? '已有对话保留原运行时；新建时选择。'
              : 'Existing conversations keep their runtime; choose it when creating one.',
          ),
        '运行时',
        'Runtime',
      ),
      providerId: label(
        union([
          ...(inherited ? [choice('', zh ? '继承' : 'Inherit')] : []),
          ...selectedProviders.map(provider => choice(provider.providerId, provider.title)),
        ]),
        '服务商',
        'Provider',
      ),
      model: label(
        union([
          ...(inherited ? [choice('', zh ? '继承' : 'Inherit')] : []),
          ...models.map(model => choice(model.id, model.label ?? model.id)),
        ]),
        '模型',
        'Model',
      ),
      effort: label(
        union([
          choice('inherit', zh ? '继承' : 'Inherit'),
          ...efforts.map(effort =>
            choice(
              effort,
              effortLabel(effort),
            )
          ),
        ]).role('radio'),
        '思考强度',
        'Effort',
      ),
      fast: label(
        Schema.union([
          ...(inherited ? [choice('', zh ? '继承' : 'Inherit')] : []),
          Schema.const(false).extra('extra', { label: zh ? '关闭' : 'Off' }),
          Schema.const(true).extra('extra', { label: zh ? '开启' : 'On' }),
        ]).role('radio').description(
          zh
            ? '仅支持 Fast 的模型可以开启；切换至不支持的模型时关闭。'
            : 'Only models that support Fast can enable it.',
        ),
        'Fast',
        'Fast',
      ),
      projectId: label(
        Schema.union([
          choice(
            '',
            readback.projectAvailability === 'unavailable'
              ? zh ? '不可用' : 'Unavailable'
              : inherited
              ? zh ? '继承' : 'Inherit'
              : zh
              ? '未修改'
              : 'Unchanged',
          ),
          ...(readback.projects ?? []).map(project => choice(project.projectId, project.name)),
          ...(typeof selection.projectId === 'string' && selection.projectId
              && !readback.projects?.some(project => project.projectId === selection.projectId)
            ? [choice(selection.projectId, selection.projectId)]
            : []),
        ]).disabled(readback.projectAvailability === 'unavailable'),
        readback.projectAvailability === 'unavailable' ? '项目（不可用）' : '项目',
        readback.projectAvailability === 'unavailable' ? 'Project (unavailable)' : 'Project',
      ),
    }
  }
  const selector = {
    adapterId: label(Schema.string(), '平台', 'Platform'),
    accountId: label(Schema.string(), '账号', 'Account'),
    tenantId: label(Schema.string(), '企业', 'Tenant'),
    conversationId: label(Schema.string(), '频道对话', 'Conversation'),
    userIds: label(Schema.array(Schema.string()), '用户名单', 'Users'),
    userGroupIds: label(Schema.array(Schema.string()), '用户组', 'User groups'),
    kinds: label(
      Schema.array(
        Schema.union([choice('direct', zh ? '私聊' : 'Direct'), choice('group', zh ? '群聊' : 'Group')]).role('radio'),
      ),
      '对话类型',
      'Chat types',
    ),
  }
  const result = Schema.object(
    readback.config
      ? {
        externalRuntimePermissions: label(
          Schema.union([
            choice('', zh ? '未启用' : 'Not enabled'),
            choice('runtime-managed', zh ? '使用运行时自身权限' : 'Use runtime permissions'),
          ]).description(
            zh
              ? '仅用于可信本地环境。外部运行时不继承 Codex 沙箱或审批策略，可能无需逐项审批；同一系统账号的进程可能访问数据并修改此设置。'
              : 'Use only in a trusted local environment. External runtimes do not inherit the Codex sandbox or approval policy and may act without individual approval; processes under the same system account may access data and change this setting.',
          ),
          '外部运行时权限',
          'External runtime permissions',
        ),
        defaults: label(
          Schema.object(modelFields((value.defaults ?? {}) as Record<string, unknown>, true)),
          '新建默认',
          'Creation defaults',
        ),
        scopes: label(
          Schema.array(
            Schema.object({
              id: label(Schema.string().required(), '规则名称', 'Rule name'),
              ...selector,
              settings: label(
                Schema.object({
                  runtime: label(
                    Schema.union([choice('', zh ? '继承' : 'Inherit'), ...runtimeChoices]),
                    '运行时',
                    'Runtime',
                  ),
                  fast: modelFields({}, true).fast,
                  projectId: modelFields({}, true).projectId,
                  providerId: label(
                    Schema.union([
                      choice('', zh ? '继承' : 'Inherit'),
                      ...providers.map(provider => choice(provider.providerId, provider.title)),
                    ]),
                    '服务商',
                    'Provider',
                  ),
                  model: label(
                    Schema.union([
                      choice('', zh ? '继承' : 'Inherit'),
                      ...[
                        ...new Map(
                          providers.flatMap(provider =>
                            provider.models.map(model => [model.id, choice(model.id, model.label ?? model.id)] as const)
                          ),
                        ).values(),
                      ],
                    ]),
                    '模型',
                    'Model',
                  ),
                  effort: label(
                    Schema.union(effortValues.map(effort => choice(effort, effortLabel(effort)))).role('radio'),
                    '思考强度',
                    'Effort',
                  ),
                }),
                '任务参数',
                'Task settings',
              ),
            }),
          ),
          '群与用户默认',
          'Scoped defaults',
        ),
        permissions: label(
          Schema.array(
            Schema.object({
              id: label(Schema.string().required(), '规则名称', 'Rule name'),
              ...selector,
              effect: label(
                Schema.union([choice('allow', zh ? '允许' : 'Allow'), choice('deny', zh ? '禁止' : 'Deny')]).role(
                  'radio',
                ),
                '处理方式',
                'Effect',
              ),
              fields: label(
                Schema.array(
                  Schema.union([
                    choice('runtime', zh ? '运行时' : 'Runtime'),
                    choice('providerId', zh ? '服务商' : 'Provider'),
                    choice('model', zh ? '模型' : 'Model'),
                    choice('effort', zh ? '强度' : 'Effort'),
                    choice('fast', 'Fast'),
                    choice('projectId', zh ? '项目' : 'Project'),
                  ]),
                ),
                '可改字段',
                'Fields',
              ),
              runtimeIds: label(Schema.array(Schema.union(runtimeChoices)), '运行时范围', 'Runtimes'),
              providerIds: label(Schema.array(Schema.string()), '服务商范围', 'Providers'),
              models: label(
                Schema.array(
                  Schema.object({
                    providerId: label(Schema.string().required(), '服务商', 'Provider'),
                    model: label(Schema.string().required(), '模型', 'Model'),
                  }),
                ),
                '模型范围',
                'Qualified models',
              ),
              efforts: label(
                Schema.array(
                  Schema.union(
                    ['inherit', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map(effort =>
                      choice(effort, effortLabel(effort))
                    ),
                  ).role('radio'),
                ),
                '强度范围',
                'Efforts',
              ),
              fastModes: label(
                Schema.array(Schema.union([
                  Schema.const(false).extra('extra', { label: zh ? '关闭' : 'Off' }),
                  Schema.const(true).extra('extra', { label: zh ? '开启' : 'On' }),
                ])),
                'Fast 范围',
                'Fast values',
              ),
              projectIds: label(
                Schema.array(Schema.union([
                  ...(readback.projects ?? []).map(project => choice(project.projectId, project.name)),
                  choice('', zh ? '请选择' : 'Choose'),
                ])),
                '项目范围',
                'Projects',
              ),
            }),
          ).description(
            zh
              ? '查询默认可用；修改必须命中允许规则。禁止优先，平台、用户组、字段和模型约束取交集。空列表表示该维度不限。'
              : 'Reads are available; writes require an allow rule. Deny wins and scope, actor, field and value constraints intersect. Empty selectors mean unrestricted.',
          ),
          '模型权限',
          'Model permissions',
        ),
      }
      : modelFields(value as Record<string, unknown>, false),
  )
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
              ...(issue.path ? { path: issue.path } : {}),
            })),
          }
          : { value: value.value }
      },
    },
  }
}
function clean(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(clean)
  if (!value || typeof value !== 'object') return value === '' ? undefined : value
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, value]) =>
      clean(value) === undefined || Array.isArray(value) && !value.length && !['scopes', 'permissions'].includes(key)
        ? []
        : [[key, clean(value)]]
    ),
  )
}
const formValue = (value: ChannelTaskFormReadback) =>
  ({ ...(value.config ?? value.settings ?? {}) }) as Record<string, unknown>
export function ChannelTaskSettingsForm(props: {
  initial: ChannelTaskFormReadback
  locale: string
  draft?: ChannelSettingsDraft
  signal: AbortSignal
  read(): Promise<ChannelTaskFormReadback>
  save(value: ChannelTaskConfig | ChannelTaskPatch, revision: number, event?: Event): Promise<ChannelTaskFormReadback>
  reviewHandle?: object
  onResult(result: ChannelManagerFormOutcomeV1): void
}) {
  const zh = props.locale.startsWith('zh'),
    draft = useMemo(() => props.draft ?? new ChannelSettingsDraft(), [props.draft])
  draft.initialize(formValue(props.initial), props.initial.revision)
  const { value, baseline, revision, conflict, formRevision } = useSyncExternalStore(draft.subscribe, draft.snapshot)
  const [readback, setReadback] = useState(props.initial),
    [busy, setBusy] = useState(false),
    [valid, setValid] = useState(true)
  const lock = useRef(false), dirty = JSON.stringify(value) !== JSON.stringify(baseline)
  const source = useMemo(() => taskSchema(readback, zh, value), [readback, zh, value])
  const ruleCardContext = useMemo(
    () => ({
      locale: props.locale,
      ...(readback.projects === undefined ? {} : { projects: readback.projects }),
    }),
    [props.locale, readback.projects],
  )
  const formRelease = useRef<(() => void) | undefined>(undefined)
  const lastTrustedEventRef = useRef<Event | undefined>(undefined)
  const untrustedInteractionRef = useRef(false)
  const pendingReviewRef = useRef<
    { readonly kind: 'save'; readonly config: ChannelTaskConfig; readonly expectedRevision: number } | undefined
  >(undefined)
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
  const persistValue = async (targetValue: Record<string, unknown>, event?: Event) => {
    if (props.signal.aborted) return
    const current = draft.snapshot()
    if (current.conflict || JSON.stringify(targetValue) === JSON.stringify(current.baseline)) return
    if (lock.current) {
      queuedSaveRef.current = { value: targetValue, ...(event === undefined ? {} : { event }) }
      return
    }
    const normalized = clean(targetValue)
    const payload = props.initial.config ? parseChannelTaskConfig(normalized) : parseChannelTaskPatch(normalized)
    pendingReviewRef.current = props.initial.config
      ? { kind: 'save', config: payload as ChannelTaskConfig, expectedRevision: current.revision }
      : undefined
    lock.current = true
    setBusy(true)
    try {
      const latest = props.reviewHandle
        ? await props.save(payload, current.revision, event)
        : await props.save(payload, current.revision)
      if (props.signal.aborted) return
      setReadback(latest)
      draft.commit(formValue(latest), latest.revision)
      props.onResult({ status: 'applied', code: 'SAVED' })
    } catch (error) {
      if (props.signal.aborted) return
      const code = error instanceof Error && /^[A-Z_]+$/u.test(error.message)
        ? error.message
        : 'TASK_SETTINGS_UNAVAILABLE'
      if (code === 'REVISION_CONFLICT') draft.markConflict()
      props.onResult({ status: code === 'REVISION_CONFLICT' ? 'conflict' : 'rejected', code })
    } finally {
      pendingReviewRef.current = undefined
      lock.current = false
      if (!props.signal.aborted) setBusy(false)
      const queued = queuedSaveRef.current
      queuedSaveRef.current = undefined
      if (queued !== undefined && !props.signal.aborted && !draft.snapshot().conflict) {
        void persistValue(queued.value, queued.event)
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
      draft.refresh(formValue(latest), latest.revision)
    } catch (error) {
      if (props.signal.aborted) return
      const code = error instanceof Error && /^[A-Z_]+$/u.test(error.message)
        ? error.message
        : 'TASK_SETTINGS_UNAVAILABLE'
      props.onResult({ status: 'rejected', code })
    } finally {
      lock.current = false
      if (!props.signal.aborted) setBusy(false)
    }
  }
  return (
    <form
      ref={form => {
        formRelease.current?.()
        formRelease.current = form && props.reviewHandle && props.initial.config
          ? registerChannelTaskDefaultsForm(props.reviewHandle, form, () => {
            if (pendingReviewRef.current) return pendingReviewRef.current
            const current = draft.snapshot()
            if (
              props.signal.aborted || !valid || current.conflict
              || JSON.stringify(current.value) === JSON.stringify(current.baseline)
            ) return undefined
            return {
              kind: 'save',
              config: parseChannelTaskConfig(clean(current.value)),
              expectedRevision: current.revision,
            }
          })
          : undefined
      }}
      className="cxr-channel-execution-form"
      data-channel-task-form={props.initial.config ? 'defaults' : 'chat'}
      onClickCapture={event => captureInteraction(event.nativeEvent)}
      onKeyDownCapture={event => captureInteraction(event.nativeEvent)}
      onSubmit={event => {
        event.preventDefault()
        if (valid && dirty && !conflict) void persistValue(value, event.nativeEvent)
      }}
    >
      {!INLINE_CHAT_EXECUTION_CSS || hasExternalHostStyles(typeof document === 'undefined' ? undefined : document)
        ? null
        : <style>{INLINE_CHAT_EXECUTION_CSS}</style>}
      <HostSchemaFormPage
        form={{
          identity: `channel-task-${formRevision}`,
          schema: source,
          baseline,
          value,
          locale: props.locale,
          disabled: busy,
          fieldIcons: {
            defaults: 'action.add',
            'defaults.runtime': 'navigation.routes',
            'defaults.providerId': 'navigation.routes',
            'defaults.model': 'agent.turn-control',
            'defaults.effort': 'agent.reasoning',
            'defaults.fast': 'action.submit',
            'defaults.projectId': 'content.folder',
            providerId: 'navigation.routes',
            runtime: 'navigation.routes',
            externalRuntimePermissions: 'content.key',
            model: 'agent.turn-control',
            effort: 'agent.reasoning',
            fast: 'action.submit',
            projectId: 'content.folder',
            scopes: 'content.tags',
            permissions: 'content.key',
          },
          choiceIcons: {
            effort: {
              inherit: 'action.follow',
              low: 'status.pending',
              medium: 'agent.reasoning',
              high: 'action.submit',
              max: 'action.enable',
            },
            'permissions.effect': { allow: 'action.enable', deny: 'action.disable' },
          },
          renderArrayItemCards: {
            scopes: cardProps => <ScopeRuleCard {...cardProps} context={ruleCardContext} />,
            permissions: cardProps => <PermissionRuleCard {...cardProps} context={ruleCardContext} />,
          },
          renderArrayEmptyStates: {
            scopes: () => (
              <p className="cxce-rules-empty">
                {zh
                  ? '暂无群与用户默认覆盖规则，点击右上角添加。'
                  : 'No scoped default overrides yet. Click + to add one.'}
              </p>
            ),
            permissions: () => (
              <p className="cxce-rules-empty">
                {zh ? '暂无模型权限规则，点击右上角添加。' : 'No model permission rules yet. Click + to add one.'}
              </p>
            ),
          },
          onChange: next => {
            const candidate = structuredClone(next.value) as Record<string, unknown>
            const previous = value as Record<string, unknown>
            const normalizeSelection = (
              selection: Record<string, unknown>,
              before: Record<string, unknown>,
              inherited: boolean,
              inheritedRuntime?: unknown,
            ) => {
              const runtimeChanged =
                (selection.runtime || inheritedRuntime || 'codex') !== (before.runtime || inheritedRuntime || 'codex')
              if (runtimeChanged) {
                selection.providerId = ''
                selection.model = ''
                selection.fast = inherited ? '' : false
                selection.effort = 'inherit'
                selection.projectId = ''
                return
              }
              const providerChanged = selection.providerId !== before.providerId
              if (!providerChanged && selection.model === before.model) return
              const provider = runtimeProviders(readback, selection.runtime || inheritedRuntime).find(provider =>
                provider.providerId === selection.providerId
              )
              if (providerChanged && !provider?.models.some(model => model.id === selection.model)) {
                selection.model = inherited ? '' : provider?.models[0]?.id ?? ''
              }
              const model = provider?.models.find(model => model.id === selection.model)
              if (selection.fast === true && model?.supportsFastMode !== true) selection.fast = false
              if (
                selection.effort !== undefined && selection.effort !== 'inherit' && (providerChanged || model)
                && !model?.reasoningCapabilities?.efforts.includes(String(selection.effort))
              ) {
                selection.effort = 'inherit'
              }
            }
            if (readback.config) {
              normalizeSelection(
                (candidate.defaults ?? {}) as Record<string, unknown>,
                (previous.defaults ?? {}) as Record<string, unknown>,
                true,
                readback.globalRuntime,
              )
              const beforeScopes = (previous.scopes ?? []) as { id?: string; settings?: Record<string, unknown> }[]
              for (const row of (candidate.scopes ?? []) as { id?: string; settings?: Record<string, unknown> }[]) {
                if (row.settings) {
                  normalizeSelection(
                    row.settings,
                    beforeScopes.find(before => before.id === row.id)?.settings ?? {},
                    true,
                    (candidate.defaults as Record<string, unknown> | undefined)?.runtime || readback.globalRuntime,
                  )
                }
              }
            } else normalizeSelection(candidate, previous, false)
            draft.change(candidate)
            setValid(next.valid)
            if (next.valid && !draft.snapshot().conflict) {
              void persistValue(candidate, lastTrustedEventRef.current)
            }
          },
          onValidationChange: snapshot => setValid(snapshot.valid),
        }}
        footer={undefined}
      />
      {conflict && (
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
      )}
    </form>
  )
}
