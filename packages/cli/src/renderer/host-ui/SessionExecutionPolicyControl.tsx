/** @jsxImportSource react */
import { type MouseEvent as ReactMouseEvent, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { SessionExecutionPolicyControlProps, SessionExecutionPolicyObservationRecoveryState } from '../../ui.js'
import {
  bindSessionExecutionRecovery,
  requestSessionExecutionReview,
  syncSessionExecutionObservation,
} from '../session-execution-review-outlet.js'
import { HostIcon } from './HostIcon.js'
import { HostMenuSurface } from './HostMenu.js'
import {
  executionApprovalLabel,
  executionNetworkLabel,
  executionProfileLabel,
  executionReviewerLabel,
  executionScopeLabel,
  executionTriggerSummary,
  isValidObservedExecutionPolicy,
  isValidUuidNonce,
} from './session-execution-policy-display.js'

export const SESSION_EXECUTION_POLICY_CONTROL_STYLES = `
.cxr-exec-policy-trigger{display:inline-flex;align-items:center;gap:5px;min-height:28px;max-width:15rem;padding:0 8px;border:1px solid transparent;border-radius:8px;background:transparent;color:var(--cx-muted);font:inherit;font-size:12px;line-height:1.3;cursor:pointer;min-width:0;touch-action:manipulation;transition:background-color 120ms ease,color 120ms ease}
.cxr-exec-policy-trigger:hover:not(:disabled),.cxr-exec-policy-trigger[aria-expanded="true"]{background:var(--cx-hover);color:var(--cx-text)}
.cxr-exec-policy-trigger:focus-visible{outline:2px solid var(--cx-focus);outline-offset:1px}
.cxr-exec-policy-trigger:disabled{opacity:var(--cx-disabled,.5);cursor:not-allowed}
.cxr-exec-policy-trigger[data-full-access="true"]{color:var(--cx-warning,#e7b75b)}
.cxr-exec-policy-trigger[data-full-access="true"]:hover:not(:disabled){color:var(--cx-warning,#e7b75b)}
.cxr-exec-policy-trigger-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cxr-exec-policy-icon{width:14px;height:14px;flex:none}
.cxr-exec-policy-caret{width:12px;height:12px;flex:none;opacity:.68}
.cxr-exec-policy-popover,.cxr-exec-policy-popover *,.cxr-exec-policy-popover *::before,.cxr-exec-policy-popover *::after{box-sizing:border-box}
.cxr-exec-policy-popover{position:fixed;z-index:2147483604;width:min(21rem,calc(100vw - 24px));max-height:min(360px,var(--cxhm-available-height,360px));overflow:auto;padding:10px;border:1px solid var(--cx-border);border-radius:11px;background:var(--cx-surface-raised,var(--cx-surface));color:var(--cx-text);box-shadow:0 12px 32px var(--cx-shadow,rgb(0 0 0 / 28%));outline:0}
.cxr-exec-policy-pop-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px}
.cxr-exec-policy-pop-title{font-size:12.5px;font-weight:650;color:var(--cx-text)}
.cxr-exec-policy-pop-badge{padding:1px 7px;border:1px solid var(--cx-border);border-radius:999px;font-size:11px;font-weight:600;color:var(--cx-muted);white-space:nowrap}
.cxr-exec-policy-axes{display:grid;gap:4px;margin:0 0 8px;padding:7px 9px;border:1px solid var(--cx-border);border-radius:8px;background:var(--cx-surface);font-size:12px}
.cxr-exec-policy-axis{display:flex;align-items:baseline;justify-content:space-between;gap:10px;min-width:0}
.cxr-exec-policy-axis dt{color:var(--cx-muted);flex:none}
.cxr-exec-policy-axis dd{margin:0;font-weight:600;text-align:end;overflow-wrap:anywhere}
.cxr-exec-policy-axis dd[data-full-access="true"]{color:var(--cx-warning,#e7b75b)}
.cxr-exec-policy-action-wrap{display:grid;gap:6px;margin:8px 0}
.cxr-exec-policy-action{appearance:none;display:inline-flex;width:100%;min-height:32px;align-items:center;justify-content:center;gap:6px;padding:6px 10px;border:1px solid var(--cx-border);border-radius:8px;background:var(--cx-surface);color:var(--cx-text);font:inherit;font-size:12px;font-weight:600;line-height:1.3;cursor:pointer;touch-action:manipulation;transition:background-color 120ms ease,border-color 120ms ease}
.cxr-exec-policy-action:hover:not(:disabled){background:var(--cx-hover);border-color:color-mix(in srgb,var(--cx-text) 24%,var(--cx-border))}
.cxr-exec-policy-action:focus-visible{outline:2px solid var(--cx-focus);outline-offset:1px}
.cxr-exec-policy-action:disabled{opacity:var(--cx-disabled,.5);cursor:not-allowed}
.cxr-exec-policy-feedback{margin:0;padding:6px 8px;border:1px solid var(--cx-border);border-radius:7px;background:var(--cx-surface);color:var(--cx-muted);font-size:11.5px;line-height:1.45;overflow-wrap:anywhere}
.cxr-exec-policy-feedback[data-tone="warning"]{border-color:color-mix(in srgb,var(--cx-warning,#e7b75b) 50%,var(--cx-border));color:var(--cx-warning,#e7b75b)}
.cxr-exec-policy-feedback[data-tone="danger"]{border-color:color-mix(in srgb,var(--cx-danger,#e06c75) 50%,var(--cx-border));color:var(--cx-danger,#e06c75)}
.cxr-exec-policy-note{margin:0;color:var(--cx-muted);font-size:11.5px;line-height:1.45}
@media(pointer:coarse){.cxr-exec-policy-trigger{min-height:34px}.cxr-exec-policy-action{min-height:38px}}
`

function joinClassName(...values: (string | undefined)[]): string {
  return values.filter((value): value is string => value !== undefined && value !== '').join(' ')
}

function defaultRecoveryMessage(
  state: SessionExecutionPolicyObservationRecoveryState,
  zh: boolean,
): string | undefined {
  switch (state) {
    case 'rejected':
      return zh
        ? '恢复会话并读取设置未获授权，已保留只读视图。'
        : 'Permission to resume the session and read settings was denied; keeping read-only view.'
    case 'unconfirmed':
      return zh
        ? '尚未读回新的原生权限观察，已保留当前视图且不会自动重试。'
        : 'No fresh native permission observation was read back; keeping current view without automatic retry.'
    case 'unavailable':
      return zh
        ? '当前会话暂不支持恢复读取权限设置。'
        : 'Resuming to read permission settings is currently unavailable for this session.'
    case 'failed':
      return zh
        ? '恢复会话并读取设置未完成，已保留只读视图。'
        : 'Could not resume the session to read settings; keeping read-only view.'
    case 'idle':
    case 'pending':
      return undefined
  }
}

/**
 * Public Host-owned trigger for session execution & approval policy review.
 * Plugins supply only an observed session reference, observation metadata, and optional
 * observation-only recovery hooks; the Host-owned Manager dialog owns all write confirmations.
 */
export function SessionExecutionPolicyControl({
  className,
  session,
  policy,
  locale,
  disabled = false,
  'aria-label': ariaLabel,
  observationRecovery,
  onPolicyUpdated,
}: SessionExecutionPolicyControlProps) {
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const recoveryBtnRef = useRef<HTMLButtonElement | null>(null)
  const recoveryBindingRef = useRef<ReturnType<typeof bindSessionExecutionRecovery>>(undefined)
  const localPendingRef = useRef(false)
  const aliveRef = useRef(true)
  const sessionKeyRef = useRef('')
  const [readOnlyOpen, setReadOnlyOpen] = useState(false)
  const [localPending, setLocalPending] = useState(false)
  const [localRecoveryOutcome, setLocalRecoveryOutcome] = useState<
    SessionExecutionPolicyObservationRecoveryState | undefined
  >(undefined)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const sessionProviderId = session?.providerId
  const sessionRemoteId = session?.remoteSessionId
  const sessionKey = `${sessionProviderId ?? ''}\u0000${sessionRemoteId ?? ''}`
  sessionKeyRef.current = sessionKey
  useEffect(() => {
    setReadOnlyOpen(false)
    localPendingRef.current = false
    setLocalPending(false)
    setLocalRecoveryOutcome(undefined)
  }, [sessionProviderId, sessionRemoteId])

  const resolvedLocale = locale ?? (typeof document !== 'undefined' ? document.documentElement.lang : '')
  const zh = resolvedLocale.toLowerCase().startsWith('zh')
  const validPolicy = isValidObservedExecutionPolicy(policy) ? policy : undefined
  const observationId = isValidUuidNonce(validPolicy?.review?.observationId)
    ? validPolicy.review.observationId
    : undefined
  const hasSessionRef = session !== undefined
    && typeof session.providerId === 'string' && session.providerId.length > 0
    && typeof session.remoteSessionId === 'string' && session.remoteSessionId.length > 0
  const canRequestHostReview = hasSessionRef && observationId !== undefined
  const hostManagedRecovery = observationRecovery?.hostManaged === true
  const recoveryState: SessionExecutionPolicyObservationRecoveryState = localRecoveryOutcome
    ?? observationRecovery?.state
    ?? 'idle'
  const recoveryPending = localPending || recoveryState === 'pending'
  const legacyRecoveryRequest = !hostManagedRecovery
      && !validPolicy
      && hasSessionRef
      && typeof observationRecovery?.onRequest === 'function'
    ? observationRecovery.onRequest
    : undefined
  const canRecover = !validPolicy && hasSessionRef && (hostManagedRecovery || legacyRecoveryRequest !== undefined)
  const recoveryMessage = !validPolicy && hasSessionRef
    ? (localRecoveryOutcome
      ? defaultRecoveryMessage(localRecoveryOutcome, zh)
      : observationRecovery?.message?.trim() || defaultRecoveryMessage(recoveryState, zh))
    : undefined
  const showRecoveryBlock = !validPolicy && hasSessionRef && (canRecover || recoveryMessage !== undefined)
  const popoverOpen = readOnlyOpen && (!disabled || recoveryPending)

  useLayoutEffect(() => {
    if (!hostManagedRecovery || !canRecover || !sessionProviderId || !sessionRemoteId) {
      recoveryBindingRef.current?.close()
      recoveryBindingRef.current = undefined
      return
    }
    const button = triggerRef.current
    if (!button) return
    const binding = bindSessionExecutionRecovery(button, {
      providerId: sessionProviderId,
      remoteSessionId: sessionRemoteId,
    })
    recoveryBindingRef.current = binding
    return () => {
      binding?.close()
      if (recoveryBindingRef.current === binding) recoveryBindingRef.current = undefined
    }
  }, [canRecover, hostManagedRecovery, sessionProviderId, sessionRemoteId])

  useEffect(() => {
    const trigger = triggerRef.current
    if (!trigger || !sessionProviderId || !sessionRemoteId || !observationId) return
    syncSessionExecutionObservation(
      trigger,
      { providerId: sessionProviderId, remoteSessionId: sessionRemoteId },
      observationId,
    )
  }, [observationId, sessionProviderId, sessionRemoteId])
  const summary = executionTriggerSummary(validPolicy, zh)
  const badgeText = validPolicy
    ? canRequestHostReview
      ? (zh ? '当前原生观察' : 'Native observation')
      : (zh ? '最近一次原生观察 · 只读' : 'Last native observation · Read-only')
    : canRecover
    ? (zh ? '未观测 · 需恢复连接' : 'Unobserved · Resume required')
    : (zh ? '未观测 · 只读' : 'Unobserved · Read-only')
  const titleText = ariaLabel ?? (validPolicy
    ? `${zh ? '执行范围' : 'Execution scope'}: ${executionScopeLabel(validPolicy.scope, zh)} · ${
      zh ? '审批策略' : 'Approval policy'
    }: ${executionApprovalLabel(validPolicy.approval, zh)}${canRequestHostReview ? '' : ` (${badgeText})`}`
    : `${zh ? '执行与审批权限' : 'Execution and approval permissions'}: ${summary.label} (${badgeText})`)
  const profileLabel = validPolicy ? executionProfileLabel(validPolicy, zh) : undefined

  const runHostManagedRecovery = (nativeEvent: Event) => {
    if (disabled || recoveryPending || observationRecovery?.disabled === true || localPendingRef.current) return
    if (!nativeEvent.isTrusted) return
    const binding = recoveryBindingRef.current
    if (!binding) {
      setLocalRecoveryOutcome('unavailable')
      setReadOnlyOpen(true)
      return
    }
    const activeSessionKey = sessionKeyRef.current
    localPendingRef.current = true
    setLocalPending(true)
    setLocalRecoveryOutcome(undefined)
    void binding.run(nativeEvent)
      .then(async result => {
        if (!aliveRef.current || sessionKeyRef.current !== activeSessionKey) return
        const reviewStatus = result.status === 'applied' ? result.sessionExecutionReview?.status : undefined
        if (result.status === 'applied' && (reviewStatus as string | undefined) === 'recovered') {
          const review = result.sessionExecutionReview as {
            readonly session?: { readonly providerId?: string; readonly remoteSessionId?: string }
            readonly policy?: { readonly access?: string; readonly review?: { readonly observationId?: string } }
          }
          const recoveredSession = review?.session
          const recoveredPolicy = review?.policy
          const recoveredObservationId = recoveredPolicy?.review?.observationId
          const sessionMatches = Boolean(
            session
              && recoveredSession
              && recoveredSession.providerId === session.providerId
              && recoveredSession.remoteSessionId === session.remoteSessionId,
          )
          const policyValid = Boolean(
            recoveredPolicy?.access === 'observed'
              && typeof recoveredObservationId === 'string'
              && recoveredObservationId.length > 0,
          )
          if (!sessionMatches || !policyValid || !recoveredSession || !recoveredObservationId) {
            setLocalRecoveryOutcome('unconfirmed')
            setReadOnlyOpen(true)
            return
          }
          try {
            await observationRecovery?.onRecovered?.()
          } catch {
            if (aliveRef.current && sessionKeyRef.current === activeSessionKey) {
              setLocalRecoveryOutcome('failed')
              setReadOnlyOpen(true)
            }
            return
          }
          if (!aliveRef.current || sessionKeyRef.current !== activeSessionKey) return
          const trigger = triggerRef.current
          if (
            !trigger
            || !requestSessionExecutionReview(
              trigger,
              {
                providerId: recoveredSession.providerId!,
                remoteSessionId: recoveredSession.remoteSessionId!,
              },
              recoveredObservationId,
              onPolicyUpdated,
            )
          ) {
            setLocalRecoveryOutcome('unconfirmed')
            setReadOnlyOpen(true)
            return
          }
          setReadOnlyOpen(false)
          return
        }
        if (result.status === 'unavailable' || reviewStatus === 'unavailable') {
          setLocalRecoveryOutcome('unavailable')
        } else if (reviewStatus === 'unconfirmed') {
          setLocalRecoveryOutcome('unconfirmed')
        } else {
          setLocalRecoveryOutcome('failed')
        }
        setReadOnlyOpen(true)
      })
      .catch(() => {
        if (aliveRef.current && sessionKeyRef.current === activeSessionKey) {
          setLocalRecoveryOutcome('failed')
          setReadOnlyOpen(true)
        }
      })
      .finally(() => {
        localPendingRef.current = false
        if (aliveRef.current) setLocalPending(false)
      })
  }

  const handleClick = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (disabled) return
    const trigger = triggerRef.current
    if (trigger && canRequestHostReview && session && observationId) {
      if (requestSessionExecutionReview(trigger, session, observationId, onPolicyUpdated)) {
        setReadOnlyOpen(false)
        return
      }
    }
    if (!validPolicy && hasSessionRef && hostManagedRecovery) {
      runHostManagedRecovery(event.nativeEvent)
      return
    }
    setReadOnlyOpen(current => !current)
  }

  const handleRecoveryClick = () => {
    if (disabled || recoveryPending || observationRecovery?.disabled === true || localPendingRef.current) return
    if (!legacyRecoveryRequest) return
    localPendingRef.current = true
    setLocalPending(true)
    let result: void | Promise<void>
    try {
      result = legacyRecoveryRequest()
    } catch {
      localPendingRef.current = false
      if (aliveRef.current) setLocalPending(false)
      return
    }
    void Promise.resolve(result)
      .catch(() => {/* Caller owns recovery outcome projection. */})
      .finally(() => {
        localPendingRef.current = false
        if (aliveRef.current) setLocalPending(false)
      })
  }

  const handleOpenHostReview = () => {
    if (disabled || !canRequestHostReview || !session || !observationId) return
    const trigger = triggerRef.current
    if (trigger && requestSessionExecutionReview(trigger, session, observationId, onPolicyUpdated)) {
      setReadOnlyOpen(false)
    }
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={joinClassName('cxr-exec-policy-trigger', className)}
        data-permission-preset={summary.category}
        data-full-access={summary.fullAccess ? 'true' : undefined}
        data-review-available={canRequestHostReview ? 'true' : undefined}
        aria-label={titleText}
        title={titleText}
        aria-haspopup="menu"
        aria-expanded={popoverOpen}
        disabled={disabled}
        onClick={handleClick}
      >
        <HostIcon token={summary.iconToken} className="cxr-exec-policy-icon" size={14} />
        <span className="cxr-exec-policy-trigger-label">{summary.label}</span>
        <svg className="cxr-exec-policy-caret" viewBox="0 0 12 12" fill="none" aria-hidden="true">
          <path
            d="M3 4.5L6 7.5L9 4.5"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>
      <HostMenuSurface
        open={popoverOpen}
        label={zh ? '执行与审批权限' : 'Execution and approval permissions'}
        anchorRef={triggerRef}
        returnFocusRef={triggerRef}
        align="end"
        className="cxr-exec-policy-popover"
        onClose={() => setReadOnlyOpen(false)}
      >
        <div className="cxr-exec-policy-pop-head">
          <span className="cxr-exec-policy-pop-title">
            {zh ? '执行与审批权限' : 'Execution and approval permissions'}
          </span>
          <span className="cxr-exec-policy-pop-badge">{badgeText}</span>
        </div>
        {validPolicy
          ? (
            <>
              <dl className="cxr-exec-policy-axes">
                <div className="cxr-exec-policy-axis">
                  <dt>{zh ? '执行范围' : 'Execution scope'}</dt>
                  <dd data-full-access={summary.fullAccess ? 'true' : undefined}>
                    {executionScopeLabel(validPolicy.scope, zh)}
                  </dd>
                </div>
                <div className="cxr-exec-policy-axis">
                  <dt>{zh ? '审批策略' : 'Approval policy'}</dt>
                  <dd>{executionApprovalLabel(validPolicy.approval, zh)}</dd>
                </div>
                <div className="cxr-exec-policy-axis">
                  <dt>{zh ? '审批方式' : 'Approval reviewer'}</dt>
                  <dd>
                    {validPolicy.reviewer !== undefined
                      ? executionReviewerLabel(validPolicy.reviewer, zh)
                      : (zh ? '未观测' : 'Unobserved')}
                  </dd>
                </div>
                <div className="cxr-exec-policy-axis">
                  <dt>{zh ? '网络策略（当前观测）' : 'Network policy (observed)'}</dt>
                  <dd>{executionNetworkLabel(validPolicy.networkAccess, zh)}</dd>
                </div>
                {profileLabel !== undefined && (
                  <div className="cxr-exec-policy-axis">
                    <dt>{zh ? '配置文件' : 'Profile'}</dt>
                    <dd>{profileLabel}</dd>
                  </div>
                )}
              </dl>
              {canRequestHostReview && (
                <div className="cxr-exec-policy-action-wrap">
                  <button
                    type="button"
                    role="menuitem"
                    className="cxr-exec-policy-action"
                    data-execution-policy-open-review="true"
                    disabled={disabled}
                    onClick={handleOpenHostReview}
                  >
                    {zh ? '核对或修改权限…' : 'Review or change permissions…'}
                  </button>
                </div>
              )}
            </>
          )
          : (
            <>
              {showRecoveryBlock && (
                <div className="cxr-exec-policy-action-wrap">
                  {!hostManagedRecovery && canRecover && (
                    <button
                      ref={recoveryBtnRef}
                      type="button"
                      role="menuitem"
                      className="cxr-exec-policy-action"
                      data-execution-policy-recovery="true"
                      aria-busy={recoveryPending || undefined}
                      disabled={disabled || recoveryPending || observationRecovery?.disabled === true}
                      onClick={handleRecoveryClick}
                    >
                      {recoveryPending
                        ? (zh ? '正在恢复并读取设置…' : 'Resuming and reading settings…')
                        : (zh ? '恢复会话并读取设置' : 'Resume session and read settings')}
                    </button>
                  )}
                  {recoveryMessage !== undefined && (
                    <p
                      className="cxr-exec-policy-feedback"
                      role={recoveryState === 'unconfirmed' ? 'status' : 'alert'}
                      data-tone={recoveryState === 'rejected' || recoveryState === 'failed' ? 'danger' : 'warning'}
                      data-execution-policy-recovery-state={recoveryState}
                    >
                      {recoveryMessage}
                    </p>
                  )}
                </div>
              )}
            </>
          )}
      </HostMenuSurface>
    </>
  )
}
