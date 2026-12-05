import { type KeyboardEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { RuntimeApprovalAction } from '../../../runtime-approval-proof.js'
import type {
  SessionExecutionChoice,
  SessionExecutionReviewAction,
  SessionExecutionReviewResult,
} from '../../../session-execution-review.js'
import type { ManagerModel } from '../../manager.js'
import { HostDialog, HostDialogAction } from '../../host-ui/HostDialog.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import {
  executionApprovalLabel,
  executionChoiceDisplay,
  executionNetworkLabel,
  executionProfileLabel,
  executionReviewerLabel,
  executionScopeLabel,
  findCurrentExecutionChoiceId,
  isObservedFullAccess,
  isValidObservedExecutionPolicy,
  isValidUuidNonce,
} from '../../host-ui/session-execution-policy-display.js'
import { registerRuntimeApprovalButton, registerSessionReviewPanel } from '../../runtime-approval-review.js'
import {
  registerSessionExecutionReviewOutlet,
  type SessionExecutionDialogRequest,
} from '../../session-execution-review-outlet.js'

type ReadyReview = Extract<SessionExecutionReviewResult, { readonly status: 'ready' }>
type SetAction = Extract<SessionExecutionReviewAction, { readonly kind: 'set-session-execution-v1' }>

type ReviewLoadState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly review: ReadyReview }
  | { readonly kind: 'error'; readonly status: 'unconfirmed' | 'unavailable' | 'changed' }

type SubmitOutcome =
  | { readonly kind: 'applied-for-next-turn'; readonly choice: SessionExecutionChoice }
  | { readonly kind: 'unconfirmed' | 'unavailable' | 'changed' }

function sameSessionRef(
  left: { readonly providerId: string; readonly remoteSessionId: string },
  right: { readonly providerId: string; readonly remoteSessionId: string },
): boolean {
  return left.providerId === right.providerId && left.remoteSessionId === right.remoteSessionId
}

function ConfirmExecutionButton(props: {
  readonly handle: object
  readonly action: SetAction
  readonly disabled: boolean
  readonly elevated: boolean
  readonly label: string
  readonly onConfirm: (action: SetAction, event: Event) => void
}) {
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  useLayoutEffect(() => {
    const button = buttonRef.current
    if (!button) return
    return registerRuntimeApprovalButton(props.handle, button, props.action)
  }, [props.action, props.handle])
  return (
    <HostDialogAction
      ref={buttonRef}
      variant="primary"
      disabled={props.disabled}
      data-session-execution-confirm="true"
      {...(props.elevated ? { className: 'cxr-review-confirm-elevated', 'data-elevated': 'true' } : {})}
      onClick={event => props.onConfirm(props.action, event.nativeEvent)}
    >
      {props.label}
    </HostDialogAction>
  )
}

/**
 * First-party Host overlay mounted in ManagerApp's DOM for reviewing and confirming
 * per-session execution & approval policy changes via signed Host actions.
 */
export function SessionExecutionReviewDialog(props: {
  readonly model: ManagerModel
  readonly locale: string
  readonly document: Document
}) {
  const zh = props.locale.toLowerCase().startsWith('zh')
  const [request, setRequest] = useState<SessionExecutionDialogRequest | undefined>(undefined)
  const [reloadSeq, setReloadSeq] = useState(0)
  const [loadState, setLoadState] = useState<ReviewLoadState>({ kind: 'loading' })
  const [selectedChoiceId, setSelectedChoiceId] = useState<string | undefined>(undefined)
  const [submitting, setSubmitting] = useState(false)
  const [outcome, setOutcome] = useState<SubmitOutcome | undefined>(undefined)
  const [handle, setHandle] = useState<object | undefined>(undefined)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const returnFocusRef = useRef<HTMLElement | null>(null)
  const readyRef = useRef<ReadyReview | undefined>(undefined)
  const activeSignalRef = useRef<AbortSignal | undefined>(undefined)
  const runRef = useRef(props.model.runtimeApprovals)
  runRef.current = props.model.runtimeApprovals

  useEffect(() => {
    return registerSessionExecutionReviewOutlet(props.document, nextRequest => {
      returnFocusRef.current = nextRequest.trigger
      setRequest(nextRequest)
      setOutcome(undefined)
      setSubmitting(false)
      setSelectedChoiceId(undefined)
      setLoadState({ kind: 'loading' })
      setReloadSeq(seq => seq + 1)
    })
  }, [props.document])

  useEffect(() => {
    if (!request) {
      readyRef.current = undefined
      setHandle(undefined)
      return
    }
    const root = panelRef.current
    if (!root) return
    const controller = new AbortController()
    activeSignalRef.current = controller.signal
    readyRef.current = undefined
    const accepts = (action: RuntimeApprovalAction): boolean => {
      if (action.kind === 'get-session-execution-v1') {
        return sameSessionRef(action.session, request.session) && action.observationId === request.observationId
      }
      if (action.kind === 'set-session-execution-v1') {
        const ready = readyRef.current
        return ready !== undefined
          && sameSessionRef(action.session, ready.session)
          && action.observationId === ready.observationId
          && ready.choices.some(choice => choice.id === action.choice)
      }
      return false
    }
    const panel = registerSessionReviewPanel(root, controller.signal, accepts)
    setHandle(panel.handle)
    setLoadState({ kind: 'loading' })

    const run = runRef.current
    if (!run) {
      setLoadState({ kind: 'error', status: 'unavailable' })
      return () => {
        controller.abort()
        if (activeSignalRef.current === controller.signal) activeSignalRef.current = undefined
        panel.close()
        readyRef.current = undefined
        setHandle(undefined)
      }
    }

    void run(
      {
        kind: 'get-session-execution-v1',
        session: request.session,
        observationId: request.observationId,
      },
      panel.handle,
    ).then(result => {
      if (controller.signal.aborted) return
      if (result.status !== 'applied' || !result.sessionExecutionReview) {
        setLoadState({ kind: 'error', status: 'unavailable' })
        return
      }
      const review = result.sessionExecutionReview
      if (review.status !== 'ready') {
        setLoadState({
          kind: 'error',
          status: review.status === 'changed' || review.status === 'unconfirmed' ? review.status : 'unavailable',
        })
        return
      }
      if (
        !sameSessionRef(review.session, request.session)
        || !isValidUuidNonce(review.observationId)
        || !isValidObservedExecutionPolicy(review.current)
      ) {
        setLoadState({ kind: 'error', status: 'changed' })
        return
      }
      readyRef.current = review
      const exactCurrentId = findCurrentExecutionChoiceId(review.current, review.choices)
      setSelectedChoiceId(exactCurrentId)
      setLoadState({ kind: 'ready', review })
    }).catch(() => {
      if (!controller.signal.aborted) setLoadState({ kind: 'error', status: 'unavailable' })
    })

    return () => {
      controller.abort()
      if (activeSignalRef.current === controller.signal) activeSignalRef.current = undefined
      panel.close()
      readyRef.current = undefined
      setHandle(undefined)
    }
  }, [reloadSeq, request])

  const readyReview = loadState.kind === 'ready' ? loadState.review : undefined
  const currentChoiceId = useMemo(
    () => (readyReview ? findCurrentExecutionChoiceId(readyReview.current, readyReview.choices) : undefined),
    [readyReview],
  )
  const selectedChoice = useMemo(
    () => readyReview?.choices.find(choice => choice.id === selectedChoiceId),
    [readyReview, selectedChoiceId],
  )
  const confirmAction = useMemo<SetAction | undefined>(() => {
    if (!readyReview || !selectedChoice) return undefined
    return {
      kind: 'set-session-execution-v1',
      session: readyReview.session,
      observationId: readyReview.observationId,
      choice: selectedChoice.id,
    }
  }, [readyReview, selectedChoice])

  const closeDialog = () => {
    if (submitting) return
    setRequest(undefined)
    setOutcome(undefined)
  }

  const handleConfirm = async (action: SetAction, nativeEvent: Event) => {
    const run = runRef.current
    const signal = activeSignalRef.current
    if (!nativeEvent.isTrusted || !handle || !run || submitting || !selectedChoice || signal?.aborted) return
    setSubmitting(true)
    setOutcome(undefined)
    try {
      const result = await run(action, handle, nativeEvent)
      if (signal?.aborted) return
      const review = result.status === 'applied' ? result.sessionExecutionReview : undefined
      if (review?.status === 'applied-for-next-turn') {
        setOutcome({ kind: 'applied-for-next-turn', choice: selectedChoice })
      } else if (review?.status === 'changed' || review?.status === 'unavailable' || review?.status === 'unconfirmed') {
        setOutcome({ kind: review.status })
      } else {
        setOutcome({ kind: 'unconfirmed' })
      }
    } catch {
      if (!signal?.aborted) setOutcome({ kind: 'unconfirmed' })
    } finally {
      if (!signal?.aborted) setSubmitting(false)
    }
  }

  const handleChoicesKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!readyReview || readyReview.choices.length === 0) return
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const radios = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)')]
    if (radios.length === 0) return
    event.preventDefault()
    const activeIndex = radios.indexOf(props.document.activeElement as HTMLButtonElement)
    const nextIndex = event.key === 'Home'
      ? 0
      : event.key === 'End'
      ? radios.length - 1
      : event.key === 'ArrowDown'
      ? (activeIndex < 0 ? 0 : (activeIndex + 1) % radios.length)
      : (activeIndex <= 0 ? radios.length - 1 : activeIndex - 1)
    const nextButton = radios[nextIndex]
    const nextId = nextButton?.dataset.choiceId
    if (nextId !== undefined) setSelectedChoiceId(nextId)
    nextButton?.focus()
  }

  const currentFullAccess = isObservedFullAccess(readyReview?.current)
  const profileLabel = readyReview ? executionProfileLabel(readyReview.current, zh) : undefined
  const selectedIsCurrent = selectedChoice !== undefined && selectedChoice.id === currentChoiceId
  const appliedChoiceDisplay = outcome?.kind === 'applied-for-next-turn'
    ? executionChoiceDisplay(outcome.choice, zh)
    : undefined

  return (
    <HostDialog
      open={request !== undefined}
      title={zh ? '应如何批准此会话操作？' : "How should this session's actions be approved?"}
      description={zh
        ? '由 CordisX Host 直接向当前会话所有者读取并确认执行与审批策略。'
        : 'CordisX Host reads and confirms execution and approval policies directly with the session owner.'}
      width="medium"
      className="cxr-review-dialog"
      returnFocusRef={returnFocusRef}
      closeOnBackdrop={!submitting}
      onClose={() => closeDialog()}
    >
      <div ref={panelRef} className="cxr-review-panel" data-session-execution-review="true">
        <div className="cxr-review-scroll">
          {request && (
            <div className="cxr-review-identity">
              <div className="cxr-review-identity-meta">
                <span>{zh ? '目标会话' : 'Target session'}</span>
                <code>{readyReview?.session.providerId ?? request.session.providerId}</code>
                <code>{readyReview?.session.remoteSessionId ?? request.session.remoteSessionId}</code>
              </div>
              <span
                className="cxr-review-badge"
                data-tone={outcome?.kind === 'applied-for-next-turn'
                  ? 'success'
                  : currentFullAccess
                  ? 'warning'
                  : undefined}
              >
                {outcome?.kind === 'applied-for-next-turn'
                  ? (zh ? '下次发送生效' : 'Applies next turn')
                  : (zh ? '当前生效观察' : 'Current observation')}
              </span>
            </div>
          )}

          {loadState.kind === 'loading' && (
            <p className="cxr-review-status" role="status">
              {zh ? '正在向会话所有者核验当前权限…' : 'Verifying current permissions with the session owner…'}
            </p>
          )}

          {loadState.kind === 'error' && (
            <p className="cxr-review-status" role="alert" data-tone="warning">
              {loadState.status === 'changed'
                ? (zh
                  ? '目标会话或权限观察已变更或过期，未加载可写选项；请重新读取会话后再核对。'
                  : 'The target session or observation changed or expired. No writable options were loaded; refresh the session first.')
                : loadState.status === 'unconfirmed'
                ? (zh
                  ? '暂时无法确认此会话的当前权限状态。'
                  : 'Could not confirm the current permission state for this session.')
                : (zh
                  ? '当前会话暂不支持权限核验或修改（只读）。'
                  : 'Permission review or updates are unavailable for this session (read-only).')}
            </p>
          )}

          {readyReview && (
            <>
              <dl className="cxr-review-facts">
                <div className="cxr-review-fact">
                  <dt>{zh ? '执行范围' : 'Execution scope'}</dt>
                  <dd data-elevated={currentFullAccess ? 'true' : undefined}>
                    {executionScopeLabel(readyReview.current.scope, zh)}
                  </dd>
                </div>
                <div className="cxr-review-fact">
                  <dt>{zh ? '审批策略' : 'Approval policy'}</dt>
                  <dd>{executionApprovalLabel(readyReview.current.approval, zh)}</dd>
                </div>
                <div className="cxr-review-fact">
                  <dt>{zh ? '审批方式' : 'Approval reviewer'}</dt>
                  <dd data-observed-reviewer={readyReview.current.reviewer ?? 'unobserved'}>
                    {readyReview.current.reviewer !== undefined
                      ? executionReviewerLabel(readyReview.current.reviewer, zh)
                      : (zh ? '未观测' : 'Unobserved')}
                  </dd>
                </div>
                <div className="cxr-review-fact">
                  <dt>{zh ? '网络策略（当前观测）' : 'Network policy (observed)'}</dt>
                  <dd
                    data-observed-network={readyReview.current.networkAccess === undefined
                      ? 'unobserved'
                      : String(readyReview.current.networkAccess)}
                  >
                    {executionNetworkLabel(readyReview.current.networkAccess, zh)}
                  </dd>
                </div>
                {profileLabel !== undefined && (
                  <div className="cxr-review-fact">
                    <dt>{zh ? '配置文件' : 'Profile'}</dt>
                    <dd>{profileLabel}</dd>
                  </div>
                )}
                <div className="cxr-review-fact">
                  <dt>{zh ? '生效时机' : 'Effect timing'}</dt>
                  <dd>
                    {outcome?.kind === 'applied-for-next-turn'
                      ? (zh ? '新配置将在下次发送生效' : 'Updated setting applies on next turn')
                      : readyReview.choices.length > 0
                      ? (zh ? '确认修改后将于下次发送生效' : 'Confirmed changes apply on next turn')
                      : (zh ? '只读观察（当前会话不可更改）' : 'Read-only observation (not editable here)')}
                  </dd>
                </div>
              </dl>

              {readyReview.choices.length > 0
                ? (
                  <>
                    {currentChoiceId === undefined && (
                      <p className="cxr-review-note" role="status" data-choice-unmatched="true">
                        {zh
                          ? '当前会话配置未与下列选项建立确切回读匹配；如需更改，请主动选择目标档位并确认。'
                          : 'Current session policy has no exact matched preset; choose a target option below to apply on next turn.'}
                      </p>
                    )}
                    <div
                      className="cxr-review-choices"
                      role="radiogroup"
                      aria-label={zh ? '可选执行与审批档位' : 'Available execution and approval modes'}
                      onKeyDown={handleChoicesKeyDown}
                    >
                      {readyReview.choices.map((choice, index) => {
                        const display = executionChoiceDisplay(choice, zh)
                        const isChecked = selectedChoiceId === choice.id
                        const isCurrent = currentChoiceId === choice.id
                        return (
                          <button
                            key={choice.id}
                            type="button"
                            role="radio"
                            tabIndex={isChecked || (selectedChoiceId === undefined && index === 0) ? 0 : -1}
                            aria-checked={isChecked}
                            data-choice-id={choice.id}
                            data-choice-kind={choice.labelKind}
                            data-current-choice={isCurrent ? 'true' : undefined}
                            data-elevated={display.elevated ? 'true' : undefined}
                            className="cxr-review-choice"
                            disabled={submitting}
                            onClick={() => {
                              setSelectedChoiceId(choice.id)
                              setOutcome(undefined)
                            }}
                          >
                            <HostIcon token={display.iconToken} className="cxr-review-choice-icon" size={18} />
                            <span className="cxr-review-choice-body">
                              <span className="cxr-review-choice-head">
                                <span className="cxr-review-choice-title">{display.title}</span>
                                {isCurrent && (
                                  <span className="cxr-review-badge">{zh ? '当前' : 'Current'}</span>
                                )}
                              </span>
                              <span className="cxr-review-choice-desc">{display.description}</span>
                              <span className="cxr-review-choice-detail">{display.detail}</span>
                            </span>
                            <span className="cxr-review-choice-check" aria-hidden="true">
                              {isChecked
                                ? (
                                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                                    <path
                                      d="M3.25 8.5L6.5 11.5L12.75 4.75"
                                      stroke="currentColor"
                                      strokeWidth="1.7"
                                      strokeLinecap="round"
                                      strokeLinejoin="round"
                                    />
                                  </svg>
                                )
                                : null}
                            </span>
                          </button>
                        )
                      })}
                    </div>
                  </>
                )
                : (
                  <p className="cxr-review-status" role="status">
                    {zh
                      ? '当前会话所有者未提供可写权限选项（例如 SSH 远端或只读会话），此处仅展示只读观察结果。'
                      : 'The session owner provides no writable permission modes for this session (for example, SSH or read-only sessions). Showing read-only observation only.'}
                  </p>
                )}
            </>
          )}

          {outcome?.kind === 'applied-for-next-turn' && appliedChoiceDisplay && (
            <p className="cxr-review-status" role="status" data-tone="success">
              {zh
                ? `已确认「${appliedChoiceDisplay.title}」，将在该会话下次发送时生效。`
                : `Confirmed "${appliedChoiceDisplay.title}". It will take effect on the next turn in this session.`}
            </p>
          )}
          {outcome && outcome.kind !== 'applied-for-next-turn' && (
            <p className="cxr-review-status" role="alert" data-tone="warning">
              {outcome.kind === 'changed'
                ? (zh
                  ? '会话权限观察已过期或发生变更，已保留原显示且未应用新配置；请重新读取后再确认。'
                  : 'The permission observation expired or changed. Original display preserved without applying; refresh and review again.')
                : outcome.kind === 'unavailable'
                ? (zh
                  ? '当前会话不支持修改此项权限，已保留原显示。'
                  : 'Permission updates are unavailable for this session. Original display preserved.')
                : (zh
                  ? '未能确认权限修改结果，已保留原显示且不会自动重试；请核对原生会话状态。'
                  : 'Could not confirm the permission update. Original display preserved without automatic retry; check the native session.')}
            </p>
          )}

          <p className="cxr-review-note">
            {zh
              ? '审批策略与执行范围独立生效；「不询问」不会扩大执行范围。此处更改仅作用于当前会话的权限配置，不授权跨运行时接续。'
              : 'Approval policy is separate from execution scope; never asking does not grant full access. This confirmation applies only to execution permissions, never cross-runtime continuation.'}
          </p>
        </div>

        <div className="cxhd-actions">
          {(loadState.kind === 'error' || outcome?.kind === 'changed' || outcome?.kind === 'unconfirmed') && (
            <HostDialogAction
              variant="secondary"
              disabled={submitting}
              onClick={() => {
                setOutcome(undefined)
                setReloadSeq(seq => seq + 1)
              }}
            >
              {zh ? '重新读取' : 'Refresh'}
            </HostDialogAction>
          )}
          <HostDialogAction variant="secondary" disabled={submitting} onClick={() => closeDialog()}>
            {outcome?.kind === 'applied-for-next-turn'
              ? (zh ? '完成' : 'Done')
              : (zh ? '关闭' : 'Close')}
          </HostDialogAction>
          {readyReview && handle && confirmAction && selectedChoice && readyReview.choices.length > 0 && (
            <ConfirmExecutionButton
              handle={handle}
              action={confirmAction}
              disabled={submitting || selectedIsCurrent || outcome?.kind === 'applied-for-next-turn'}
              elevated={selectedChoice.scope === 'full-access'}
              label={submitting
                ? (zh ? '正在确认…' : 'Confirming…')
                : selectedChoice.scope === 'full-access'
                ? (zh ? '确认授予完全访问权限' : 'Confirm full access')
                : (zh ? '确认并用于下次发送' : 'Apply for next turn')}
              onConfirm={(action, event) => void handleConfirm(action, event)}
            />
          )}
        </div>
      </div>
    </HostDialog>
  )
}
