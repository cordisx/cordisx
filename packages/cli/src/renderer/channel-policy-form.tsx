import { useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import type { ChannelManagerFormOutcomeV1 } from '@cordisx/protocol/channel-manager/v7'
import { HostSchemaFormPage } from './host-ui/SchemaForm.js'
import { HostIcon } from './host-ui/HostIcon.js'
import { hasExternalHostStyles } from './host-ui/tdesign-styles.js'
import { channelPolicyFormSchema, normalizeChannelPolicyForm } from './channel-policy-prompt.js'
import type { ChannelSettingsFormSectionV1 } from '@cordisx/protocol/channel-manager/v11'
import { ChannelSettingsDraft } from './channel-settings-draft.js'
import { parseChannelConversationPolicy } from '../launcher/channel-conversation-policy.js'
import {
  channelPolicyChoiceIcons,
  channelPolicyChoiceLabels,
  channelPolicyFieldIcons,
  type ChannelPolicyFormInput,
  channelPolicyFormValue,
  channelPolicySectionFields,
  channelPolicyVisibleFieldPaths,
} from './channel-policy-form-model.js'
import { CoordinatorRolePolicyCard, DispatchModeRuleCard } from './channel-policy-rule-cards.js'
import chatExecutionCss from './manager/manager-chat-execution.css?inline'

declare const __CORDISX_STANDALONE_EXTERNAL_STYLES__: boolean | undefined

const INLINE_CHAT_EXECUTION_CSS = typeof __CORDISX_STANDALONE_EXTERNAL_STYLES__ !== 'undefined'
    && __CORDISX_STANDALONE_EXTERNAL_STYLES__
  ? ''
  : chatExecutionCss

/** The same schema and normalization as the modal, with a persistent page draft. */
export function ChannelPolicyForm(props: {
  readonly policy: ChannelPolicyFormInput
  readonly revision?: number
  readonly draft?: ChannelSettingsDraft
  readonly section?: Exclude<ChannelSettingsFormSectionV1, 'new-chats'>
  readonly workflowFields?: boolean
  readonly locale: string
  readonly signal: AbortSignal
  readonly save: (policy: unknown) => Promise<ChannelManagerFormOutcomeV1>
  readonly refresh: () => Promise<
    ChannelPolicyFormInput | { readonly policy: ChannelPolicyFormInput; readonly revision: number }
  >
  readonly onResult: (result: ChannelManagerFormOutcomeV1) => void
}) {
  const zh = props.locale.startsWith('zh')
  const localDraft = useMemo(() => new ChannelSettingsDraft(), [])
  const draft = props.draft ?? localDraft
  draft.initialize(channelPolicyFormValue(props.policy, props.workflowFields === true), props.revision ?? 0)
  const { value, baseline, conflict, formRevision } = useSyncExternalStore(draft.subscribe, draft.snapshot)
  const [busy, setBusy] = useState(false)
  const [valid, setValid] = useState(true)
  const schema = useMemo(() => channelPolicyFormSchema(zh, true, props.workflowFields === true, props.section), [
    zh,
    props.workflowFields,
    props.section,
  ])
  const submitting = useRef(false)
  const dirty = props.section === undefined
    ? JSON.stringify(value) !== JSON.stringify(baseline)
    : channelPolicySectionFields[props.section].some(key =>
      JSON.stringify(value[key]) !== JSON.stringify(baseline[key])
    )
  const save = async () => {
    if (!valid || !dirty || submitting.current || props.signal.aborted || conflict) return
    submitting.current = true
    setBusy(true)
    try {
      const normalized = normalizeChannelPolicyForm(value)
      const result = await props.save(normalized)
      if (props.signal.aborted) return
      if (result.status === 'applied') {
        if (!props.draft) {
          draft.commit(
            channelPolicyFormValue(parseChannelConversationPolicy(normalized), props.workflowFields === true),
            draft.snapshot().revision + 1,
          )
        }
      } else if (result.code === 'REVISION_CONFLICT') draft.markConflict()
      props.onResult(result)
    } catch {
      if (!props.signal.aborted) props.onResult({ status: 'unavailable', code: 'CHANNEL_POLICY_UNAVAILABLE' })
    } finally {
      submitting.current = false
      if (!props.signal.aborted) setBusy(false)
    }
  }
  const refresh = async () => {
    if (submitting.current || props.signal.aborted) return
    submitting.current = true
    setBusy(true)
    try {
      const current = await props.refresh()
      if (props.signal.aborted) return
      const readback = 'policy' in current ? current : { policy: current, revision: draft.snapshot().revision }
      draft.refresh(channelPolicyFormValue(readback.policy, props.workflowFields === true), readback.revision)
    } catch {
      if (!props.signal.aborted) props.onResult({ status: 'unavailable', code: 'CHANNEL_POLICY_UNAVAILABLE' })
    } finally {
      submitting.current = false
      if (!props.signal.aborted) setBusy(false)
    }
  }
  return (
    <form
      className="cxr-channel-policy-page"
      data-channel-policy-form="inline"
      onSubmit={event => {
        event.preventDefault()
        void save()
      }}
    >
      {!INLINE_CHAT_EXECUTION_CSS || hasExternalHostStyles(typeof document === 'undefined' ? undefined : document)
        ? null
        : <style>{INLINE_CHAT_EXECUTION_CSS}</style>}
      <HostSchemaFormPage
        form={{
          identity: `channel-conversation-policy-${formRevision}`,
          schema,
          baseline,
          fieldIcons: channelPolicyFieldIcons,
          choiceIcons: channelPolicyChoiceIcons,
          ...(zh ? { choiceLabels: channelPolicyChoiceLabels } : {}),
          renderArrayItemCards: {
            dispatchModes: cardProps => <DispatchModeRuleCard {...cardProps} locale={props.locale} />,
            'coordinator.rolePolicies': cardProps => <CoordinatorRolePolicyCard {...cardProps} locale={props.locale} />,
          },
          renderArrayEmptyStates: {
            dispatchModes: () => (
              <p className="cxce-rules-empty">
                {zh
                  ? '暂无分范围调度覆盖规则，默认沿用上方消息调度模式；点击右上角添加。'
                  : 'No scoped dispatch overrides yet. Click + to add one.'}
              </p>
            ),
            'coordinator.rolePolicies': () => (
              <p className="cxce-rules-empty">
                {zh
                  ? '暂无自定义角色执行策略（默认：管理员工作区可写，普通成员只读）；点击右上角添加。'
                  : 'No custom role policies yet (defaults: admin workspace-write, member read-only). Click + to add one.'}
              </p>
            ),
          },
          ...(props.section === undefined
            ? {}
            : {
              fieldPaths: channelPolicyVisibleFieldPaths(props.section, value),
            }),
          value,
          locale: props.locale,
          disabled: busy,
          onChange: next => {
            draft.change(next.value)
            setValid(next.valid)
          },
          onValidationChange: next => setValid(next.valid),
        }}
        footer={
          <div className="cxf-form-actions">
            <span className="cxf-status" role="status">
              {conflict
                ? zh
                  ? '其他窗口已修改配置；重新读取后可继续保存本页修改。'
                  : 'Configuration changed in another window. Refresh before saving your retained draft.'
                : dirty
                ? zh ? '有未保存的修改' : 'Unsaved changes'
                : ''}
            </span>
            <div className="cxf-form-action-buttons">
              <Button
                type="button"
                variant="outline"
                icon={<HostIcon token="action.refresh" />}
                disabled={busy}
                onClick={() => void refresh()}
              >
                {zh ? '重新读取' : 'Refresh'}
              </Button>
              <Button
                type="button"
                variant="outline"
                icon={<HostIcon token="action.reset" />}
                disabled={!dirty || busy}
                onClick={() => {
                  if (props.section === undefined) draft.reset()
                  else draft.resetFields(channelPolicySectionFields[props.section])
                }}
              >
                {zh ? '撤销修改' : 'Undo changes'}
              </Button>
              <Button
                type="submit"
                theme="primary"
                icon={<HostIcon token="action.save" />}
                loading={busy}
                disabled={!valid || !dirty || busy || conflict}
              >
                {zh ? '保存' : 'Save'}
              </Button>
            </div>
          </div>
        }
      />
    </form>
  )
}
