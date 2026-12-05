import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  canonicalContinuationCategories,
  CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
  type CordisXContinuationHistoryCategoryV1,
  type CordisXPlatformContinuationOmissionV1,
  type CordisXPlatformContinuationResultV1,
  validPlatformContinuationDisclosure,
  validPlatformContinuationRequest,
} from '../../../platform-continuation.js'
import type { CordisXPlatformResult } from '../../../platform-contracts.js'
import type { RuntimeApprovalAction } from '../../../runtime-approval-proof.js'
import { HostDialog, HostDialogAction } from '../../host-ui/HostDialog.js'
import {
  type ContinuationReview,
  continuationReviewPresenter,
  registerContinuationReviewPresenter,
} from '../../platform/continuation-review-presenter.js'
import { registerRuntimeApprovalButton, registerSessionReviewPanel } from '../../runtime-approval-review.js'

type ContinuationResult = CordisXPlatformResult<CordisXPlatformContinuationResultV1>

interface ActiveContinuationReview {
  readonly review: ContinuationReview
  readonly valid: boolean
  readonly resolve: (result: ContinuationResult) => void
}

function rejectedResult(operationId: string): ContinuationResult {
  return {
    ok: true,
    value: {
      contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
      state: 'rejected',
      operationId,
      code: 'permission-denied',
    },
  }
}

function unknownResult(operationId: string): ContinuationResult {
  return {
    ok: true,
    value: {
      contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
      state: 'unknown',
      operationId,
    },
  }
}

/**
 * Validate continuation review consistency:
 * - Exact source, target, digest, and reasoningEffort binding.
 * - Valid non-empty, duplicate-free disclosure and request payloads.
 * - Requested history categories MUST be a non-empty subset of disclosed categories
 *   (undisclosed content can never be sent; valid subsets are accepted).
 */
export function validateContinuationReviewConsistency(review: ContinuationReview): boolean {
  const { action, disclosure } = review
  if (action.kind !== 'start-session-continuation-v1') return false
  if (!validPlatformContinuationDisclosure(disclosure) || !validPlatformContinuationRequest(action.request)) {
    return false
  }
  if (disclosure.mode !== 'linked' || action.request.mode !== 'linked') return false
  if (
    disclosure.source.providerId !== action.request.source.providerId
    || disclosure.source.remoteSessionId !== action.request.source.remoteSessionId
  ) return false
  if (
    disclosure.target.providerId !== action.request.target.providerId
    || disclosure.target.modelId !== action.request.target.modelId
  ) return false
  if (disclosure.disclosureDigest !== action.request.disclosureDigest) return false
  if (disclosure.settings?.reasoningEffort !== action.request.settings?.reasoningEffort) return false
  const disclosedSet = new Set(disclosure.historyCategories)
  if (disclosedSet.size === 0 || disclosedSet.size !== disclosure.historyCategories.length) return false
  const requestedCategories = action.request.historyCategories
  if (requestedCategories.length === 0) return false
  const requestedSet = new Set(requestedCategories)
  if (requestedSet.size !== requestedCategories.length) return false
  if (requestedCategories.some(category => !disclosedSet.has(category))) return false
  return true
}

/** Return the exact canonical categories that will actually be transferred for a validated review. */
export function continuationSentCategories(
  review: ContinuationReview,
): readonly CordisXContinuationHistoryCategoryV1[] {
  if (!validateContinuationReviewConsistency(review)) return []
  if (review.action.request.mode !== 'linked') return []
  return canonicalContinuationCategories(review.action.request.historyCategories) ?? []
}

function historyCategoryLabel(category: CordisXContinuationHistoryCategoryV1, zh: boolean): string {
  switch (category) {
    case 'user-text':
      return zh ? '用户消息文本' : 'User messages'
    case 'assistant-text':
      return zh ? '助手回复文本' : 'Assistant replies'
    case 'plan':
      return zh ? '计划记录' : 'Plans'
    case 'command':
      return zh ? '命令记录' : 'Commands'
    case 'tool':
      return zh ? '工具调用摘要' : 'Tool activity'
  }
}

function omissionLabel(omission: CordisXPlatformContinuationOmissionV1, zh: boolean): string {
  switch (omission) {
    case 'attachment':
      return zh ? '附件' : 'Attachments'
    case 'raw-reasoning':
      return zh ? '原始思考过程' : 'Raw reasoning'
    case 'encrypted-reasoning':
      return zh ? '加密思考内容' : 'Encrypted reasoning'
    case 'unsupported':
      return zh ? '不支持的内容' : 'Unsupported items'
    case 'not-authorized':
      return zh ? '未授权历史范围' : 'Unauthorized scope'
  }
}

function ConfirmContinuationButton(props: {
  readonly handle: object
  readonly action: ContinuationReview['action']
  readonly disabled: boolean
  readonly label: string
  readonly onConfirm: (event: Event) => void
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
      data-continuation-review-confirm="true"
      onClick={event => props.onConfirm(event.nativeEvent)}
    >
      {props.label}
    </HostDialogAction>
  )
}

/**
 * First-party Host confirmation surface registered via `registerContinuationReviewPresenter`.
 * Distinct from execution-policy confirmation: authorizes only one exact `start-session-continuation-v1`
 * action and transitions uncertain post-dispatch outcomes to reconcile-only `unknown`.
 */
export function ContinuationReviewDialog(props: {
  readonly locale: string
  readonly document: Document
}) {
  const zh = props.locale.toLowerCase().startsWith('zh')
  const [active, setActive] = useState<ActiveContinuationReview | undefined>(undefined)
  const [submitting, setSubmitting] = useState(false)
  const [handle, setHandle] = useState<object | undefined>(undefined)
  const activeRef = useRef<ActiveContinuationReview | undefined>(undefined)
  const dispatchedRef = useRef(false)
  const settledRef = useRef(false)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const returnFocusRef = useRef<HTMLElement | null>(null)

  const settleActive = (result: ContinuationResult) => {
    const current = activeRef.current
    if (!current || settledRef.current) return
    settledRef.current = true
    activeRef.current = undefined
    setSubmitting(false)
    setActive(undefined)
    current.resolve(result)
  }

  useEffect(() => {
    if (continuationReviewPresenter() !== undefined) return
    const presenter = (review: ContinuationReview): Promise<ContinuationResult> => {
      const operationId = review.action.request.operationId
      if (review.signal.aborted || activeRef.current !== undefined) {
        return Promise.resolve(rejectedResult(operationId))
      }
      return new Promise<ContinuationResult>(resolve => {
        const currentFocus = props.document.activeElement
        returnFocusRef.current = currentFocus instanceof HTMLElement ? currentFocus : null
        dispatchedRef.current = false
        settledRef.current = false
        const entry: ActiveContinuationReview = {
          review,
          valid: validateContinuationReviewConsistency(review),
          resolve,
        }
        activeRef.current = entry
        setSubmitting(false)
        setActive(entry)
      })
    }
    let dispose: (() => void) | undefined
    try {
      dispose = registerContinuationReviewPresenter(presenter)
    } catch {
      return
    }
    return () => {
      dispose?.()
      const current = activeRef.current
      if (current && !settledRef.current) {
        const operationId = current.review.action.request.operationId
        settleActive(dispatchedRef.current ? unknownResult(operationId) : rejectedResult(operationId))
      }
    }
  }, [props.document])

  useLayoutEffect(() => {
    if (!active) {
      setHandle(undefined)
      return
    }
    const root = panelRef.current
    if (!root) return
    const controller = new AbortController()
    const expectedActionJson = JSON.stringify(active.review.action)
    const accepts = (candidate: RuntimeApprovalAction): boolean =>
      candidate.kind === 'start-session-continuation-v1' && JSON.stringify(candidate) === expectedActionJson
    const panel = registerSessionReviewPanel(root, controller.signal, accepts)
    setHandle(panel.handle)

    const onAbort = () => {
      const operationId = active.review.action.request.operationId
      settleActive(dispatchedRef.current ? unknownResult(operationId) : rejectedResult(operationId))
    }
    if (active.review.signal.aborted) {
      onAbort()
    } else {
      active.review.signal.addEventListener('abort', onAbort, { once: true })
    }

    return () => {
      active.review.signal.removeEventListener('abort', onAbort)
      controller.abort()
      panel.close()
      setHandle(undefined)
    }
  }, [active])

  const handleCancel = () => {
    if (!active || dispatchedRef.current || submitting) return
    settleActive(rejectedResult(active.review.action.request.operationId))
  }

  const handleConfirm = async (nativeEvent: Event) => {
    if (!active || !active.valid || !handle || !nativeEvent.isTrusted || dispatchedRef.current || submitting) return
    dispatchedRef.current = true
    setSubmitting(true)
    const operationId = active.review.action.request.operationId
    try {
      const result = await active.review.submit(handle, nativeEvent)
      settleActive(result)
    } catch {
      settleActive(unknownResult(operationId))
    }
  }

  const disclosure = active?.review.disclosure
  const request = active?.review.action.request
  const includedCategories = active ? continuationSentCategories(active.review) : []

  return (
    <HostDialog
      open={active !== undefined}
      title={zh ? '确认跨运行时接续会话' : 'Confirm cross-runtime continuation'}
      description={zh
        ? '请核对来源会话、目标运行时与模型以及即将发送至新会话的历史范围。关闭或取消将中止本次接续。'
        : 'Review the source chat, target runtime and model, and history sent to the new session. Closing cancels without starting continuation.'}
      width="medium"
      className="cxr-review-dialog"
      returnFocusRef={returnFocusRef}
      closeOnBackdrop={!submitting}
      onClose={() => handleCancel()}
    >
      <div ref={panelRef} className="cxr-review-panel" data-continuation-review="true">
        <div className="cxr-review-scroll">
          {active && !active.valid && (
            <p className="cxr-review-status" role="alert" data-tone="danger">
              {zh
                ? '接续披露信息与请求目标或摘要不一致，已阻止确认。请取消后重试。'
                : 'Continuation disclosure did not match the requested target or digest. Confirmation is blocked; cancel and retry.'}
            </p>
          )}

          {active && disclosure && request && (
            <>
              <dl className="cxr-review-facts">
                <div className="cxr-review-fact">
                  <dt>{zh ? '来源提供方' : 'Source provider'}</dt>
                  <dd>{disclosure.source.providerId}</dd>
                </div>
                <div className="cxr-review-fact">
                  <dt>{zh ? '来源会话' : 'Source session'}</dt>
                  <dd>
                    <code>{disclosure.source.remoteSessionId}</code>
                  </dd>
                </div>
                <div className="cxr-review-fact">
                  <dt>{zh ? '目标运行时' : 'Target runtime'}</dt>
                  <dd>{`${disclosure.destination.runtimeLabel} (${disclosure.destination.runtimeId})`}</dd>
                </div>
                <div className="cxr-review-fact">
                  <dt>{zh ? '目标服务' : 'Target service'}</dt>
                  <dd>{`${disclosure.destination.serviceLabel} (${disclosure.destination.serviceId})`}</dd>
                </div>
                <div className="cxr-review-fact">
                  <dt>{zh ? '目标提供方 / 模型' : 'Target provider / model'}</dt>
                  <dd>{`${disclosure.target.providerId} / ${disclosure.target.modelId}`}</dd>
                </div>
                {disclosure.settings?.reasoningEffort && (
                  <div className="cxr-review-fact">
                    <dt>{zh ? '目标推理强度' : 'Target reasoning effort'}</dt>
                    <dd>{disclosure.settings.reasoningEffort}</dd>
                  </div>
                )}
                <div className="cxr-review-fact">
                  <dt>{zh ? '发起插件' : 'Requesting plugin'}</dt>
                  <dd>{active.review.action.pluginId}</dd>
                </div>
              </dl>

              {active.valid && includedCategories.length > 0 && (
                <div className="cxr-review-digest">
                  <span className="cxr-review-digest-label">
                    {zh ? '将发往新会话的历史内容' : 'History sent to the new session'}
                  </span>
                  <div className="cxr-review-chips" data-continuation-categories="true">
                    {includedCategories.map(category => (
                      <span key={category} className="cxr-review-chip">
                        {historyCategoryLabel(category, zh)}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {disclosure.omitted.length > 0 && (
                <div className="cxr-review-digest">
                  <span className="cxr-review-digest-label">
                    {zh ? '不会转移的内容' : 'Omitted from transfer'}
                  </span>
                  <div className="cxr-review-chips" data-continuation-omitted="true">
                    {disclosure.omitted.map(item => (
                      <span key={item} className="cxr-review-chip" data-omitted="true">
                        {omissionLabel(item, zh)}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              <div className="cxr-review-digest">
                <span className="cxr-review-digest-label">
                  {zh ? '本次同意摘要 (Consent Digest)' : 'Consent digest'}
                </span>
                <code data-continuation-digest="true">{disclosure.disclosureDigest}</code>
                <span className="cxr-review-digest-label">
                  {zh ? '操作标识 (Operation ID)' : 'Operation ID'}
                </span>
                <code data-continuation-operation="true">{request.operationId}</code>
              </div>
            </>
          )}

          <p className="cxr-review-note">
            {zh
              ? '选定历史内容将发往上述目标提供方以创建新会话。此确认仅授权本次跨运行时接续，不等同于会话执行或审批权限修改；若派发后结果不确定，将进入只读核对且不会自动重试。'
              : 'Selected history will be sent to the target provider above to create a new session. This confirmation authorizes only this continuation and never changes execution or approval permissions. Uncertain outcomes after dispatch enter read-only reconciliation without automatic retry.'}
          </p>
        </div>

        <div className="cxhd-actions">
          <HostDialogAction variant="secondary" disabled={submitting} onClick={() => handleCancel()}>
            {zh ? '取消' : 'Cancel'}
          </HostDialogAction>
          {active && handle && (
            <ConfirmContinuationButton
              handle={handle}
              action={active.review.action}
              disabled={!active.valid || submitting}
              label={submitting
                ? (zh ? '正在创建接续会话…' : 'Starting continuation…')
                : (zh ? '确认并接续会话' : 'Confirm continuation')}
              onConfirm={event => void handleConfirm(event)}
            />
          )}
        </div>
      </div>
    </HostDialog>
  )
}
