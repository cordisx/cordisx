import { useEffect, useRef, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import type { ManagerModel } from '../../manager.js'
import type { RuntimeApprovalAction } from '../../../runtime-approval-proof.js'
import type { ChannelManagerActionResult } from '../../../launcher/channel-manager-api.js'
import { registerRuntimeApprovalButton, registerRuntimeApprovalPanel } from '../../runtime-approval-review.js'
import { HostIcon } from '../../host-ui/HostIcon.js'

type Item = NonNullable<ChannelManagerActionResult['runtimeApprovals']>[number]
type Answer = Extract<RuntimeApprovalAction, { kind: 'answer' }>

function DecisionButton(props: {
  readonly handle: object
  readonly action: Answer
  readonly disabled: boolean
  readonly label: string
  readonly decide: (action: Answer, event: Event) => void
}) {
  const unbind = useRef<(() => void) | undefined>(undefined)
  useEffect(() => () => unbind.current?.(), [])
  return (
    <Button
      tag="button"
      type="button"
      variant="outline"
      disabled={props.disabled}
      ref={element => {
        unbind.current?.()
        unbind.current = element ? registerRuntimeApprovalButton(props.handle, element, props.action) : undefined
      }}
      onClick={event => props.decide(props.action, event.nativeEvent)}
    >
      {props.label}
    </Button>
  )
}

/** Runtime approvals are owned by the shared service, regardless of which client displays them. */
export function RuntimeApprovalsPanel(
  props: { readonly run: NonNullable<ManagerModel['runtimeApprovals']>; readonly locale: string },
) {
  const root = useRef<HTMLElement | null>(null)
  const [handle, setHandle] = useState<object>()
  const [items, setItems] = useState<readonly Item[]>([])
  const [unavailable, setUnavailable] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const inflight = useRef(false)
  const run = useRef(props.run)
  run.current = props.run
  const zh = props.locale.startsWith('zh')
  const refreshList = async (targetHandle: object, signal?: AbortSignal) => {
    if (inflight.current || signal?.aborted) return
    inflight.current = true
    try {
      const result = await run.current({ kind: 'list' }, targetHandle)
      if (result.status !== 'applied' || !Array.isArray(result.runtimeApprovals)) throw new Error('unavailable')
      if (!signal?.aborted) {
        setItems(result.runtimeApprovals)
        setUnavailable(false)
      }
    } catch {
      if (!signal?.aborted) setUnavailable(true)
    } finally {
      inflight.current = false
    }
  }
  useEffect(() => {
    if (!root.current) return
    const controller = new AbortController()
    const panel = registerRuntimeApprovalPanel(root.current, controller.signal)
    setHandle(panel.handle)
    void refreshList(panel.handle, controller.signal)
    const revalidate = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void refreshList(panel.handle, controller.signal)
    }
    const timer = setInterval(() => void refreshList(panel.handle, controller.signal), 5_000)
    window.addEventListener('focus', revalidate)
    document.addEventListener('visibilitychange', revalidate)
    return () => {
      controller.abort()
      panel.close()
      clearInterval(timer)
      window.removeEventListener('focus', revalidate)
      document.removeEventListener('visibilitychange', revalidate)
    }
  }, [])
  const decide = async (operation: Answer, event: Event) => {
    if (!handle || busy) return
    setBusy(true)
    try {
      const result = await run.current(operation, handle, event)
      const status = result.runtimeApprovalResult
      if (result.status !== 'applied' || !status) throw new Error('unavailable')
      setMessage(
        status === 'resolved'
          ? zh ? '运行时已确认审批决定。' : 'The runtime confirmed the decision.'
          : status === 'submitted'
          ? zh ? '决定已提交，等待运行时确认。' : 'Decision submitted; waiting for the runtime.'
          : status === 'unknown'
          ? zh
            ? '结果未知，请核对运行时状态；不会自动重试。'
            : 'Result unknown; check the runtime. It will not be retried.'
          : status === 'unavailable'
          ? zh ? '审批服务暂不可用，未提交决定。' : 'The approval service is unavailable; no decision was submitted.'
          : zh
          ? '审批已失效或不支持此决定。'
          : 'The approval expired or does not support this decision.',
      )
      try {
        const latest = await run.current({ kind: 'list' }, handle)
        if (latest.status === 'applied' && latest.runtimeApprovals) setItems(latest.runtimeApprovals)
      } catch { /* The decision result remains valid when its follow-up read fails. */ }
    } catch {
      setMessage(zh ? '审批结果无法确认，请核对运行时状态。' : 'Could not confirm the approval result.')
    } finally {
      setBusy(false)
    }
  }
  const labels = {
    pending: zh ? '等待审批' : 'Pending',
    submitted: zh ? '已提交，等待确认' : 'Submitted; awaiting confirmation',
    resolved: zh ? '已确认' : 'Confirmed',
    cancelled: zh ? '已取消' : 'Cancelled',
    unknown: zh ? '结果未知' : 'Unknown',
  }
  const decisions = {
    accept: zh ? '批准一次' : 'Allow once',
    acceptForSession: zh ? '本会话批准' : 'Allow for session',
    decline: zh ? '拒绝' : 'Deny',
  }
  const pendingCount = items.filter(item => item.state === 'pending').length
  return (
    <section ref={root} className="cxce-section cxce-approvals" data-runtime-approvals-panel="true">
      <header className="cxce-section-header">
        <div className="cxce-section-title-group">
          <h2>{zh ? '运行时审批' : 'Runtime approvals'}</h2>
          {pendingCount > 0
            ? (
              <span className="cxce-section-badge">
                {zh ? `${pendingCount} 项待处理` : `${pendingCount} pending`}
              </span>
            )
            : null}
        </div>
      </header>
      {unavailable && (
        <p className="cxce-inline-notice" data-tone="warning" role="status">
          <HostIcon token="status.warning" size={15} />
          <span>{zh ? '暂时无法连接核心服务。' : 'The service is temporarily unavailable.'}</span>
        </p>
      )}
      {!unavailable && items.length === 0 && (
        <div className="cxce-empty-card" data-runtime-approvals-empty="true">
          <span className="cxce-empty-card-icon" aria-hidden="true">
            <HostIcon token="control.check" size={15} />
          </span>
          <p className="cxce-empty-card-text">{zh ? '暂无审批请求。' : 'No approval requests.'}</p>
        </div>
      )}
      {message && <p className="cxce-inline-notice" role="status">{message}</p>}
      {items.length > 0 && (
        <div className="cxce-approval-list">
          {items.map(item => (
            <article key={item.id} className="cxce-approval-card" data-state={item.state}>
              <div className="cxce-approval-card-head">
                <p className="cxce-approval-summary">{item.summary}</p>
                <span className="cxce-approval-state" data-state={item.state}>{labels[item.state]}</span>
              </div>
              {item.reason && <p className="cxce-approval-reason">{item.reason}</p>}
              <p className="cxce-approval-meta">
                {zh ? '任务' : 'Task'}: {item.threadId}
                {item.source
                  ? ` · ${
                    item.state === 'unknown' ? zh ? '尝试来源' : 'Attempted from' : zh ? '来源' : 'Source'
                  }: ${item.source}`
                  : ''}
                {item.decision ? ` · ${decisions[item.decision]}` : ''}
              </p>
              {handle && item.state === 'pending' && (
                <div className="cxf-form-action-buttons">
                  <DecisionButton
                    handle={handle}
                    action={{ kind: 'answer', id: item.id, threadId: item.threadId, decision: 'accept' }}
                    disabled={busy || unavailable}
                    label={zh ? '批准一次' : 'Allow once'}
                    decide={(action, event) => void decide(action, event)}
                  />
                  {item.sessionApproval && (
                    <DecisionButton
                      handle={handle}
                      action={{ kind: 'answer', id: item.id, threadId: item.threadId, decision: 'acceptForSession' }}
                      disabled={busy || unavailable}
                      label={zh ? '本会话批准' : 'Allow for session'}
                      decide={(action, event) => void decide(action, event)}
                    />
                  )}
                  <DecisionButton
                    handle={handle}
                    action={{ kind: 'answer', id: item.id, threadId: item.threadId, decision: 'decline' }}
                    disabled={busy || unavailable}
                    label={zh ? '拒绝' : 'Deny'}
                    decide={(action, event) => void decide(action, event)}
                  />
                </div>
              )}
            </article>
          ))}
        </div>
      )}
    </section>
  )
}
