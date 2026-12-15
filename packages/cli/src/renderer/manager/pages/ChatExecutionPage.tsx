import { useEffect, useMemo, useState } from 'react'
import type { ChatExecutionReadbackV1 } from '@cordisx/protocol/chat-execution-settings/v1'
import type { ManagerModel } from '../../manager.js'
import type { NotificationCenter } from '../../notifications/model.js'
import { ChatExecutionForm } from '../../chat-execution-form.js'
import { LoadingState } from '../../host-ui/BrandLoader.js'
import { EmptyState } from '../../host-ui/EmptyState.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { RuntimeApprovalsPanel } from './RuntimeApprovalsPanel.js'
import { ChannelTaskDefaultsPanel } from './ChannelTaskDefaultsPanel.js'

/** Profile defaults stay Host-owned; plugin settings destinations cannot replace this page. */
export function ChatExecutionPage(
  { model, locale, notifications }: {
    model: ManagerModel
    locale: string
    notifications?: NotificationCenter
  },
) {
  const [state, setState] = useState<{ signal: AbortSignal; readback?: ChatExecutionReadbackV1; error?: boolean }>()
  const zh = locale.startsWith('zh'), workflow = model.chatExecution
  const notification = useMemo(
    () =>
      notifications?.bind({
        key: 'host:chat-execution',
        pluginId: 'host',
        active: () => true,
        presentation: () => ({ name: 'CordisX' }),
      }),
    [notifications],
  )
  useEffect(() => () => notification?.dispose(), [notification])
  useEffect(() => {
    const lifetime = new AbortController()
    setState({ signal: lifetime.signal })
    if (workflow) {
      void workflow.read(undefined, lifetime.signal).then(readback => {
        if (!lifetime.signal.aborted) setState({ signal: lifetime.signal, readback })
      }).catch(() => {
        if (!lifetime.signal.aborted) setState({ signal: lifetime.signal, error: true })
      })
    }
    return () => lifetime.abort()
  }, [workflow])
  return (
    <section className="cxr-page cxce-page" data-chat-creation-defaults-page="true">
      <section className="cxce-section cxce-execution-defaults">
        <header className="cxce-section-header">
          <div className="cxce-section-title-group">
            <span className="cxce-section-icon" aria-hidden="true">
              <HostIcon token="turns-control" size={14} />
            </span>
            <h2>{zh ? '默认对话执行策略' : 'Default chat execution policy'}</h2>
          </div>
        </header>
        {!workflow || state?.error
          ? (
            <EmptyState
              icon="settings"
              title={zh ? '执行配置暂不可用' : 'Execution settings unavailable'}
              description={zh ? '当前原生运行时尚未连接。' : 'The native runtime is not connected.'}
            />
          )
          : state?.readback
          ? (
            <ChatExecutionForm
              initial={state.readback}
              serviceOwnedDefaults={workflow.serviceOwnedDefaults}
              locale={locale}
              signal={state.signal}
              read={() => workflow.read(undefined, state.signal)}
              save={(settings, revision, event) => workflow.saveDefaults(settings, revision, event)}
              onResult={result => {
                notification?.api.show({
                  kind: 'chat.execution.settings',
                  type: result.status === 'applied' ? 'success' : 'error',
                  message: result.status === 'applied'
                    ? workflow.serviceOwnedDefaults
                      ? zh ? '已保存，新建服务对话时使用。' : 'Saved for new service-created chats.'
                      : zh
                      ? '已保存，新建对话时使用。'
                      : 'Saved for newly created chats.'
                    : result.code === 'REVISION_CONFLICT'
                    ? zh ? '配置已变化，请重新读取后保存。' : 'Settings changed. Refresh before saving.'
                    : zh
                    ? '暂时无法保存执行配置。'
                    : 'Execution settings could not be saved.',
                })
              }}
            />
          )
          : (
            <div className="cxce-loading-card">
              <LoadingState variant="inline" label={zh ? '正在读取…' : 'Loading…'} />
            </div>
          )}
      </section>
      {model.runtimeApprovals && <RuntimeApprovalsPanel run={model.runtimeApprovals} locale={locale} />}
      {model.channelTaskDefaults && <ChannelTaskDefaultsPanel run={model.channelTaskDefaults} locale={locale} />}
    </section>
  )
}
