import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { RuntimeApprovalAction } from '../../../runtime-approval-proof.js'
import type {
  SessionExecutionChoice,
  SessionExecutionReviewAction,
  SessionExecutionReviewResult,
} from '../../../session-execution-review.js'
import type { ManagerModel } from '../../manager.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { HostMenuSurface } from '../../host-ui/HostMenu.js'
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
  policyToPresetId,
  writeLastUsedExecutionPreset,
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

function ChoiceActionButton(props: {
  readonly handle: object | undefined
  readonly action: SetAction
  readonly choice: SessionExecutionChoice
  readonly zh: boolean
  readonly isCurrent: boolean
  readonly isPending: boolean
  readonly isAppliedNextTurn: boolean
  readonly disabled: boolean
  readonly onSelect: (choice: SessionExecutionChoice, action: SetAction, event: Event) => void
}) {
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  useLayoutEffect(() => {
    const button = buttonRef.current
    if (!button || !props.handle) return
    return registerRuntimeApprovalButton(props.handle, button, props.action)
  }, [props.action, props.handle])
  const display = executionChoiceDisplay(props.choice, props.zh)
  const isChecked = props.isAppliedNextTurn || props.isCurrent
  return (
    <button
      ref={buttonRef}
      type="button"
      role="menuitemradio"
      aria-checked={isChecked}
      aria-busy={props.isPending || undefined}
      data-choice-id={props.choice.id}
      data-choice-kind={props.choice.labelKind}
      data-current-choice={props.isCurrent ? 'true' : undefined}
      data-applied-next-turn={props.isAppliedNextTurn ? 'true' : undefined}
      data-elevated={display.elevated ? 'true' : undefined}
      data-menu-initial={isChecked ? 'true' : undefined}
      className="cxr-review-choice"
      disabled={props.disabled}
      onClick={event => props.onSelect(props.choice, props.action, event.nativeEvent)}
    >
      <HostIcon token={display.iconToken} className="cxr-review-choice-icon" size={16} />
      <span className="cxr-review-choice-body">
        <span className="cxr-review-choice-head">
          <span className="cxr-review-choice-title">{display.title}</span>
          {props.isAppliedNextTurn
            ? (
              <span className="cxr-review-badge" data-tone="success">
                {props.zh ? '下次生效' : 'Next turn'}
              </span>
            )
            : props.isCurrent
            ? <span className="cxr-review-badge">{props.zh ? '当前' : 'Current'}</span>
            : null}
        </span>
        <span className="cxr-review-choice-desc">{display.description}</span>
        <span className="cxr-review-choice-detail">{display.detail}</span>
      </span>
      <span className="cxr-review-choice-check" aria-hidden="true">
        {isChecked
          ? (
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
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
}

/**
 * First-party Host anchored menu mounted in ManagerApp's DOM for inspecting and directly setting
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
  const [pendingChoiceId, setPendingChoiceId] = useState<string | undefined>(undefined)
  const [outcome, setOutcome] = useState<SubmitOutcome | undefined>(undefined)
  const [handle, setHandle] = useState<object | undefined>(undefined)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const triggerAnchorRef = useRef<HTMLElement | null>(null)
  const returnFocusRef = useRef<HTMLElement | null>(null)
  const readyRef = useRef<ReadyReview | undefined>(undefined)
  const activeSignalRef = useRef<AbortSignal | undefined>(undefined)
  const requestRef = useRef<SessionExecutionDialogRequest | undefined>(undefined)
  const submittingRef = useRef(false)
  const runRef = useRef(props.model.runtimeApprovals)
  runRef.current = props.model.runtimeApprovals
  requestRef.current = request
  submittingRef.current = pendingChoiceId !== undefined

  useEffect(() => {
    return registerSessionExecutionReviewOutlet(
      props.document,
      nextRequest => {
        const current = requestRef.current
        if (
          current
          && current.trigger === nextRequest.trigger
          && sameSessionRef(current.session, nextRequest.session)
          && current.observationId === nextRequest.observationId
        ) {
          if (!submittingRef.current) {
            setRequest(undefined)
            setOutcome(undefined)
          }
          return
        }
        returnFocusRef.current = nextRequest.trigger
        triggerAnchorRef.current = nextRequest.trigger
        setRequest(nextRequest)
        setOutcome(undefined)
        setPendingChoiceId(undefined)
        setLoadState({ kind: 'loading' })
        setReloadSeq(seq => seq + 1)
      },
      (action, handle, event) =>
        runRef.current
          ? runRef.current(action, handle, event)
          : Promise.resolve({ status: 'unavailable' as const }),
      (trigger, session, nextObservationId) => {
        const current = requestRef.current
        if (
          !current
          || current.trigger !== trigger
          || !sameSessionRef(current.session, session)
          || current.observationId === nextObservationId
          || submittingRef.current
        ) return
        setRequest({ ...current, observationId: nextObservationId })
        setReloadSeq(seq => seq + 1)
      },
    )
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
    const previousReady = readyRef.current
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
    if (!previousReady || !sameSessionRef(previousReady.session, request.session)) {
      setLoadState({ kind: 'loading' })
    }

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
  const submitting = pendingChoiceId !== undefined

  const closeMenu = () => {
    if (submitting) return
    setRequest(undefined)
    setOutcome(undefined)
  }

  const handleSelectChoice = async (
    choice: SessionExecutionChoice,
    action: SetAction,
    nativeEvent: Event,
  ) => {
    const run = runRef.current
    const signal = activeSignalRef.current
    if (!nativeEvent.isTrusted || !handle || !run || submitting || signal?.aborted) return
    if (choice.id === currentChoiceId && outcome?.kind !== 'applied-for-next-turn') {
      closeMenu()
      return
    }
    setPendingChoiceId(choice.id)
    setOutcome(undefined)
    try {
      const result = await run(action, handle, nativeEvent)
      if (signal?.aborted) return
      const review = result.status === 'applied' ? result.sessionExecutionReview : undefined
      if (review?.status === 'applied-for-next-turn') {
        const chosenPreset = policyToPresetId(choice)
        if (chosenPreset !== undefined) {
          writeLastUsedExecutionPreset(chosenPreset, action.session.providerId)
        }
        setOutcome({ kind: 'applied-for-next-turn', choice })
        void Promise.resolve(requestRef.current?.onApplied?.()).catch(() => undefined)
      } else if (review?.status === 'changed' || review?.status === 'unavailable' || review?.status === 'unconfirmed') {
        setOutcome({ kind: review.status })
      } else {
        setOutcome({ kind: 'unconfirmed' })
      }
    } catch {
      if (!signal?.aborted) setOutcome({ kind: 'unconfirmed' })
    } finally {
      if (!signal?.aborted) setPendingChoiceId(undefined)
    }
  }

  const currentFullAccess = isObservedFullAccess(readyReview?.current)
  const profileLabel = readyReview ? executionProfileLabel(readyReview.current, zh) : undefined
  const appliedChoiceDisplay = outcome?.kind === 'applied-for-next-turn'
    ? executionChoiceDisplay(outcome.choice, zh)
    : undefined

  return (
    <HostMenuSurface
      open={request !== undefined}
      label={zh ? '执行与审批权限' : 'Execution and approval permissions'}
      anchorRef={triggerAnchorRef}
      returnFocusRef={returnFocusRef}
      align="end"
      className="cxr-review-menu"
      onClose={() => closeMenu()}
    >
      <div ref={panelRef} className="cxr-review-panel" data-session-execution-review="true" role="none">
        <div className="cxr-review-pop-head">
          <span className="cxr-review-pop-title">
            {zh ? '执行与审批权限' : 'Execution and approval permissions'}
          </span>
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
          readyReview.choices.length > 0
            ? (
              <div className="cxr-review-choices" role="none">
                {currentChoiceId === undefined && (
                  <p className="cxr-review-note" role="status" data-choice-unmatched="true">
                    {zh
                      ? '当前会话配置未与下列选项建立确切回读匹配；选择目标档位后将于下次发送生效。'
                      : 'Current session policy has no exact matched preset; select an option below to apply on next turn.'}
                  </p>
                )}
                {readyReview.choices.map(choice => {
                  const action: SetAction = {
                    kind: 'set-session-execution-v1',
                    session: readyReview.session,
                    observationId: readyReview.observationId,
                    choice: choice.id,
                  }
                  return (
                    <ChoiceActionButton
                      key={choice.id}
                      handle={handle}
                      action={action}
                      choice={choice}
                      zh={zh}
                      isCurrent={currentChoiceId === choice.id}
                      isPending={pendingChoiceId === choice.id}
                      isAppliedNextTurn={outcome?.kind === 'applied-for-next-turn'
                        && outcome.choice.id === choice.id}
                      disabled={submitting || !handle}
                      onSelect={(picked, nextAction, nativeEvent) =>
                        void handleSelectChoice(picked, nextAction, nativeEvent)}
                    />
                  )
                })}
              </div>
            )
            : (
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
                        ? (zh ? '选择新档位后将于下次发送生效' : 'Selected option applies on next turn')
                        : (zh ? '只读观察（当前会话不可更改）' : 'Read-only observation (not editable here)')}
                    </dd>
                  </div>
                </dl>

                <p className="cxr-review-status" role="status">
                  {zh
                    ? '当前会话所有者未提供可写权限选项（例如 SSH 远端或只读会话），此处仅展示只读观察结果。'
                    : 'The session owner provides no writable permission modes for this session (for example, SSH or read-only sessions). Showing read-only observation only.'}
                </p>
              </>
            )
        )}

        {submitting && (
          <p className="cxr-review-status" role="status">
            {zh ? '正在应用权限设置…' : 'Applying permission setting…'}
          </p>
        )}

        {outcome?.kind === 'applied-for-next-turn' && appliedChoiceDisplay && (
          <p className="cxr-review-status" role="status" data-tone="success">
            {zh
              ? `已设置「${appliedChoiceDisplay.title}」，将在该会话下次发送时生效。`
              : `Set "${appliedChoiceDisplay.title}". It will take effect on the next turn in this session.`}
          </p>
        )}
        {outcome && outcome.kind !== 'applied-for-next-turn' && (
          <p className="cxr-review-status" role="alert" data-tone="warning">
            {outcome.kind === 'changed'
              ? (zh
                ? '会话权限观察已过期或发生变更，已保留原显示且未应用新配置；请重新读取。'
                : 'The permission observation expired or changed. Original display preserved without applying; refresh to retry.')
              : outcome.kind === 'unavailable'
              ? (zh
                ? '当前会话不支持修改此项权限，已保留原显示。'
                : 'Permission updates are unavailable for this session. Original display preserved.')
              : (zh
                ? '未能确认权限修改结果，已保留原显示且不会自动重试；请核对原生会话状态。'
                : 'Could not confirm the permission update. Original display preserved without automatic retry; check the native session.')}
          </p>
        )}

        {(loadState.kind === 'error' || outcome?.kind === 'changed' || outcome?.kind === 'unconfirmed') && (
          <button
            type="button"
            role="menuitem"
            className="cxr-exec-policy-action"
            data-session-execution-refresh="true"
            disabled={submitting}
            onClick={() => {
              setOutcome(undefined)
              setReloadSeq(seq => seq + 1)
            }}
          >
            {zh ? '重新读取' : 'Refresh'}
          </button>
        )}
      </div>
    </HostMenuSurface>
  )
}
