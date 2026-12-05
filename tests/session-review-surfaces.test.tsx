import type { PlatformExecutionPolicyV1 } from '@cordisx/protocol/platform-execution-policy/v1'
import { JSDOM } from 'jsdom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cordisXSharedModuleSource } from '../packages/cli/src/launcher/react-virtual-modules.js'
import {
  CORDISX_PLATFORM_CONTINUATION_DISCLOSURE_CONTRACT_V1,
  CORDISX_PLATFORM_CONTINUATION_REQUEST_CONTRACT_V1,
  CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
  type CordisXContinuationHistoryCategoryV1,
  type CordisXPlatformContinuationDisclosureV1,
} from '../packages/cli/src/platform-continuation.js'
import type { ManagerModel } from '../packages/cli/src/renderer/manager.js'
import {
  classifyExecutionPolicySummary,
  findCurrentExecutionChoiceId,
  isExactExecutionChoiceMatch,
  isObservedFullAccess,
} from '../packages/cli/src/renderer/host-ui/session-execution-policy-display.js'
import type { ContinuationReview } from '../packages/cli/src/renderer/platform/continuation-review-presenter.js'
import type { SessionExecutionChoice } from '../packages/cli/src/session-execution-review.js'

const globals = Object.fromEntries(
  [
    'window',
    'document',
    'HTMLElement',
    'HTMLButtonElement',
    'HTMLInputElement',
    'Element',
    'Node',
    'Event',
    'MouseEvent',
    'KeyboardEvent',
    'IS_REACT_ACT_ENVIRONMENT',
  ].map(key => [key, Reflect.get(globalThis, key)]),
)

const OBS_ID = '11111111-1111-4111-8111-111111111111'
const OWNER_OBS_ID = '22222222-2222-4222-8222-222222222222'
const CHOICE_ASK = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const CHOICE_FULL = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const DIGEST = 'a'.repeat(64)

function installDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://example.test/',
  })
  Object.defineProperty(dom.window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
  })
  Object.defineProperty(dom.window.document, 'hidden', { configurable: true, value: false })
  Object.assign(dom.window.HTMLElement.prototype, { attachEvent() {}, detachEvent() {} })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  return dom
}

async function loadRendererModules() {
  vi.resetModules()
  const [
    React,
    { createRoot },
    { installSharedReactRuntime, SHARED_REACT_STYLES },
    { SessionExecutionReviewDialog },
    { ContinuationReviewDialog, continuationSentCategories, validateContinuationReviewConsistency },
    { continuationReviewPresenter },
    { consumeRuntimeApprovalClick, runtimeApprovalPanelCurrent },
  ] = await Promise.all([
    import('react'),
    import('react-dom/client'),
    import('../packages/cli/src/renderer/react-runtime.js'),
    import('../packages/cli/src/renderer/manager/components/SessionExecutionReviewDialog.js'),
    import('../packages/cli/src/renderer/manager/components/ContinuationReviewDialog.js'),
    import('../packages/cli/src/renderer/platform/continuation-review-presenter.js'),
    import('../packages/cli/src/renderer/runtime-approval-review.js'),
  ])
  return {
    React,
    act: React.act,
    createRoot,
    installSharedReactRuntime,
    SHARED_REACT_STYLES,
    SessionExecutionReviewDialog,
    ContinuationReviewDialog,
    continuationSentCategories,
    validateContinuationReviewConsistency,
    continuationReviewPresenter,
    consumeRuntimeApprovalClick,
    runtimeApprovalPanelCurrent,
  }
}

function makeContinuationReview(options: {
  readonly disclosedCategories?: readonly [
    CordisXContinuationHistoryCategoryV1,
    ...CordisXContinuationHistoryCategoryV1[],
  ]
  readonly requestedCategories?: readonly [
    CordisXContinuationHistoryCategoryV1,
    ...CordisXContinuationHistoryCategoryV1[],
  ]
  readonly digest?: string
  readonly requestDigest?: string
  readonly targetModelId?: string
  readonly requestTargetModelId?: string
  readonly reasoningEffort?: string
  readonly requestReasoningEffort?: string
  readonly submit?: ContinuationReview['submit']
  readonly signal?: AbortSignal
} = {}): ContinuationReview {
  const disclosedCategories = options.disclosedCategories
    ?? (['user-text', 'assistant-text', 'plan', 'command'] as const)
  const requestedCategories = options.requestedCategories ?? (['user-text', 'assistant-text'] as const)
  const digest = options.digest ?? DIGEST
  const requestDigest = options.requestDigest ?? digest
  const targetModelId = options.targetModelId ?? 'claude-sonnet-4'
  const requestTargetModelId = options.requestTargetModelId ?? targetModelId
  const disclosure: CordisXPlatformContinuationDisclosureV1 = {
    contract: CORDISX_PLATFORM_CONTINUATION_DISCLOSURE_CONTRACT_V1,
    mode: 'linked',
    source: { providerId: 'codex', remoteSessionId: 'src-1' },
    target: { providerId: 'claude-acp', modelId: targetModelId },
    ...(options.reasoningEffort !== undefined
      ? {
        settings: {
          contract: 'cordisx.platform-creation-settings/v1' as const,
          schemaVersion: 1 as const,
          reasoningEffort: options.reasoningEffort,
        },
      }
      : {}),
    destination: {
      runtimeId: 'claude-code',
      runtimeLabel: 'Claude Code',
      serviceId: 'anthropic',
      serviceLabel: 'Anthropic',
    },
    logicalConversationId: 'logical-1',
    expectedRevision: 1,
    historyCategories: disclosedCategories,
    omitted: ['attachment', 'raw-reasoning'],
    handoff: 'none',
    targetProviderMayReceive: true,
    disclosureDigest: digest,
  }
  return {
    action: {
      kind: 'start-session-continuation-v1',
      pluginId: 'cordisx-conversations',
      sourceLocator: 'b'.repeat(64),
      moduleGeneration: 'gen-1',
      artifactIntegrity: `sha256:${'c'.repeat(64)}`,
      request: {
        contract: CORDISX_PLATFORM_CONTINUATION_REQUEST_CONTRACT_V1,
        operationId: 'op-123',
        mode: 'linked',
        source: { providerId: 'codex', remoteSessionId: 'src-1' },
        target: { providerId: 'claude-acp', modelId: requestTargetModelId },
        ...(options.requestReasoningEffort !== undefined
          ? {
            settings: {
              contract: 'cordisx.platform-creation-settings/v1' as const,
              schemaVersion: 1 as const,
              reasoningEffort: options.requestReasoningEffort,
            },
          }
          : {}),
        disclosureDigest: requestDigest,
        historyCategories: requestedCategories,
      },
    },
    disclosure,
    signal: options.signal ?? new AbortController().signal,
    submit: options.submit ?? vi.fn(),
  }
}

afterEach(() => {
  globalThis.__cordisxSharedReactRuntime?.dispose()
  Object.assign(globalThis, globals)
})

describe('Host first-party session execution & continuation review surfaces (JSDOM unit checks)', () => {
  it('exports only the public SessionExecutionPolicyControl trigger and never exposes signing or registration APIs', async () => {
    const dom = installDom()
    try {
      const { SHARED_REACT_STYLES } = await loadRendererModules()
      const uiSource = cordisXSharedModuleSource('cordisx/ui')
      expect(uiSource).toContain(
        'export const SessionExecutionPolicyControl = runtime.ui.SessionExecutionPolicyControl;',
      )
      expect(uiSource).not.toContain('registerSessionExecutionReviewOutlet')
      expect(uiSource).not.toContain('requestSessionExecutionReview')
      expect(uiSource).not.toContain('registerSessionReviewPanel')
      expect(uiSource).not.toContain('registerRuntimeApprovalButton')
      expect(uiSource).not.toContain('registerContinuationReviewPresenter')
      expect(SHARED_REACT_STYLES).toContain('.cxr-exec-policy-trigger')
      expect(SHARED_REACT_STYLES).toContain('.cxhd-backdrop *::after{box-sizing:border-box}')
      expect(SHARED_REACT_STYLES).toContain('.cxhd-dialog,.cxhd-dialog[data-width]{width:100%')
      expect(SHARED_REACT_STYLES).toContain('.cxhd-body{flex:1 1 auto;min-width:0;min-height:0;overflow:auto')
    } finally {
      dom.window.close()
    }
  })

  it('accepts only a unique Host-provided selected:true match without requiring choice.networkAccess or guessing missing reviewer', () => {
    const builtInAsk: PlatformExecutionPolicyV1 = {
      contract: 'cordisx.platform-execution-policy/v1',
      schemaVersion: 1,
      access: 'observed',
      scope: 'workspace-write',
      approval: 'on-request',
      reviewer: 'user',
      networkAccess: false,
      namedProfile: true,
      profileKind: 'built-in',
    }
    const missingReviewerAsk: PlatformExecutionPolicyV1 = {
      contract: 'cordisx.platform-execution-policy/v1',
      schemaVersion: 1,
      access: 'observed',
      scope: 'workspace-write',
      approval: 'on-request',
      networkAccess: false,
      profileKind: 'built-in',
    }
    const customNamedAsk: PlatformExecutionPolicyV1 = {
      ...builtInAsk,
      profileKind: 'custom',
    }
    const neverAskWorkspace: PlatformExecutionPolicyV1 = {
      contract: 'cordisx.platform-execution-policy/v1',
      schemaVersion: 1,
      access: 'observed',
      scope: 'workspace-write',
      approval: 'never',
      reviewer: 'user',
    }
    const askChoiceWithoutNetwork: SessionExecutionChoice = {
      id: CHOICE_ASK,
      labelKind: 'ask-user',
      scope: 'workspace-write',
      approval: 'on-request',
      reviewer: 'user',
      selected: true,
    }
    const askChoiceUnflagged: SessionExecutionChoice = {
      id: CHOICE_ASK,
      labelKind: 'ask-user',
      scope: 'workspace-write',
      approval: 'on-request',
      reviewer: 'user',
    }
    const fullChoice: SessionExecutionChoice = {
      id: CHOICE_FULL,
      labelKind: 'full-access',
      scope: 'full-access',
      approval: 'never',
      reviewer: 'user',
    }
    const askChoiceConflictingNetwork: SessionExecutionChoice = {
      ...askChoiceWithoutNetwork,
      networkAccess: true,
    }

    expect(isExactExecutionChoiceMatch(builtInAsk, askChoiceWithoutNetwork)).toBe(true)
    expect(findCurrentExecutionChoiceId(builtInAsk, [askChoiceWithoutNetwork, fullChoice])).toBe(CHOICE_ASK)
    expect(classifyExecutionPolicySummary(builtInAsk)).toBe('ask')

    expect(findCurrentExecutionChoiceId(builtInAsk, [askChoiceUnflagged, fullChoice])).toBeUndefined()
    expect(
      findCurrentExecutionChoiceId(builtInAsk, [askChoiceWithoutNetwork, { ...fullChoice, selected: true }]),
    ).toBeUndefined()

    expect(isExactExecutionChoiceMatch(missingReviewerAsk, askChoiceWithoutNetwork)).toBe(false)
    expect(findCurrentExecutionChoiceId(missingReviewerAsk, [askChoiceWithoutNetwork, fullChoice])).toBeUndefined()

    expect(isExactExecutionChoiceMatch(builtInAsk, askChoiceConflictingNetwork)).toBe(false)
    expect(findCurrentExecutionChoiceId(builtInAsk, [askChoiceConflictingNetwork, fullChoice])).toBeUndefined()

    expect(isExactExecutionChoiceMatch(customNamedAsk, askChoiceWithoutNetwork)).toBe(false)
    expect(findCurrentExecutionChoiceId(customNamedAsk, [askChoiceWithoutNetwork, fullChoice])).toBeUndefined()
    expect(classifyExecutionPolicySummary(customNamedAsk)).toBe('custom')

    expect(isObservedFullAccess(neverAskWorkspace)).toBe(false)
    expect(classifyExecutionPolicySummary(neverAskWorkspace)).toBe('custom')
  })

  it('accepts valid non-empty continuation subsets and rejects empty, out-of-bounds, duplicate, or mismatched disclosures', async () => {
    const dom = installDom()
    try {
      const { validateContinuationReviewConsistency, continuationSentCategories } = await loadRendererModules()

      // Legal non-empty subset: requested ['user-text', 'assistant-text'] ⊂ disclosed ['user-text', 'assistant-text', 'plan', 'command'].
      const validSubset = makeContinuationReview({
        disclosedCategories: ['user-text', 'assistant-text', 'plan', 'command'],
        requestedCategories: ['assistant-text', 'user-text'],
      })
      expect(validateContinuationReviewConsistency(validSubset)).toBe(true)
      expect(continuationSentCategories(validSubset)).toEqual(['user-text', 'assistant-text'])

      // Exact full set also passes.
      const fullSet = makeContinuationReview({
        disclosedCategories: ['user-text', 'assistant-text'],
        requestedCategories: ['user-text', 'assistant-text'],
      })
      expect(validateContinuationReviewConsistency(fullSet)).toBe(true)
      expect(continuationSentCategories(fullSet)).toEqual(['user-text', 'assistant-text'])

      // Out-of-bounds category ('tool' not disclosed) MUST be rejected.
      const outOfBounds = makeContinuationReview({
        disclosedCategories: ['user-text', 'assistant-text'],
        requestedCategories: ['user-text', 'tool'],
      })
      expect(validateContinuationReviewConsistency(outOfBounds)).toBe(false)
      expect(continuationSentCategories(outOfBounds)).toEqual([])

      // Empty requested or empty disclosed MUST be rejected.
      const emptyRequested = makeContinuationReview({
        requestedCategories: [] as unknown as readonly ['user-text'],
      })
      expect(validateContinuationReviewConsistency(emptyRequested)).toBe(false)
      const emptyDisclosed = makeContinuationReview({
        disclosedCategories: [] as unknown as readonly ['user-text'],
      })
      expect(validateContinuationReviewConsistency(emptyDisclosed)).toBe(false)

      // Duplicate requested or duplicate disclosed MUST be rejected.
      const duplicateRequested = makeContinuationReview({
        requestedCategories: ['user-text', 'user-text'] as unknown as readonly ['user-text'],
      })
      expect(validateContinuationReviewConsistency(duplicateRequested)).toBe(false)
      const duplicateDisclosed = makeContinuationReview({
        disclosedCategories: ['user-text', 'user-text'] as unknown as readonly ['user-text'],
      })
      expect(validateContinuationReviewConsistency(duplicateDisclosed)).toBe(false)

      // Digest, target, or reasoningEffort mismatch MUST be rejected.
      expect(
        validateContinuationReviewConsistency(makeContinuationReview({ requestDigest: 'd'.repeat(64) })),
      ).toBe(false)
      expect(
        validateContinuationReviewConsistency(makeContinuationReview({ requestTargetModelId: 'other-model' })),
      ).toBe(false)
      expect(
        validateContinuationReviewConsistency(
          makeContinuationReview({ reasoningEffort: 'high', requestReasoningEffort: 'low' }),
        ),
      ).toBe(false)
    } finally {
      dom.window.close()
    }
  })

  it('binds Host permission review, blocks untrusted synthetic clicks from submitting, and restores focus on Escape', async () => {
    const dom = installDom()
    const {
      React,
      act,
      createRoot,
      installSharedReactRuntime,
      SessionExecutionReviewDialog,
      consumeRuntimeApprovalClick,
      runtimeApprovalPanelCurrent,
    } = await loadRendererModules()
    const runtime = installSharedReactRuntime(dom.window.document)
    const { SessionExecutionPolicyControl } = runtime.ui
    const session = { providerId: 'codex', remoteSessionId: 'sess-1' }
    const observedPolicy: PlatformExecutionPolicyV1 = {
      contract: 'cordisx.platform-execution-policy/v1',
      schemaVersion: 1,
      access: 'observed',
      review: { observationId: OBS_ID },
      scope: 'workspace-write',
      approval: 'on-request',
      reviewer: 'user',
      networkAccess: false,
      profileKind: 'built-in',
    }
    const choices: readonly SessionExecutionChoice[] = [
      {
        id: CHOICE_ASK,
        labelKind: 'ask-user',
        scope: 'workspace-write',
        approval: 'on-request',
        reviewer: 'user',
        selected: true,
      },
      {
        id: CHOICE_FULL,
        labelKind: 'full-access',
        scope: 'full-access',
        approval: 'never',
        reviewer: 'user',
      },
    ]

    const calls: unknown[] = []
    let capturedHandle: object | undefined
    const runtimeApprovals: NonNullable<ManagerModel['runtimeApprovals']> = async (operation, handle) => {
      calls.push(operation)
      capturedHandle = handle
      expect(runtimeApprovalPanelCurrent(handle, operation)).toBe(true)
      if (operation.kind === 'get-session-execution-v1') {
        return {
          status: 'applied',
          sessionExecutionReview: {
            status: 'ready',
            session,
            observationId: OWNER_OBS_ID,
            current: observedPolicy,
            choices,
          },
        }
      }
      return { status: 'unavailable' }
    }
    const model = { runtimeApprovals } as unknown as ManagerModel
    const root = createRoot(dom.window.document.getElementById('root')!)

    try {
      await act(async () => {
        root.render(
          React.createElement(
            React.Fragment,
            null,
            React.createElement(SessionExecutionPolicyControl, { session, policy: observedPolicy, locale: 'zh-CN' }),
            React.createElement(SessionExecutionReviewDialog, {
              model,
              locale: 'zh-CN',
              document: dom.window.document,
            }),
          ),
        )
      })

      const trigger = dom.window.document.querySelector<HTMLButtonElement>('.cxr-exec-policy-trigger')!
      expect(trigger).not.toBeNull()
      expect(trigger.dataset.fullAccess).toBeUndefined()

      await act(async () => {
        trigger.click()
      })

      const dialog = dom.window.document.querySelector('[data-session-execution-review="true"]')!
      expect(dialog).not.toBeNull()
      expect(dom.window.document.querySelector('[role="dialog"] > .cxhd-header')).not.toBeNull()
      expect(dialog.querySelector('.cxr-review-scroll')?.parentElement).toBe(dialog)
      expect(dialog.querySelector('.cxhd-actions')?.parentElement).toBe(dialog)
      expect(dialog.textContent).toContain('sess-1')
      expect(dialog.textContent).toContain('请求批准')
      expect(dialog.textContent).toContain('完全访问权限')
      expect(dialog.querySelector('[data-observed-network="false"]')?.textContent).toBe('禁止')

      const radios = [...dialog.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
      expect(radios).toHaveLength(2)
      expect(radios[0]!.getAttribute('aria-checked')).toBe('true')
      expect(radios[0]!.dataset.currentChoice).toBe('true')
      expect(radios[1]!.dataset.elevated).toBe('true')

      // Selecting elevated full-access via keyboard enables confirm button and binds set-session-execution-v1.
      await act(async () => {
        radios[0]!.focus()
        radios[0]!.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      })
      expect(radios[1]!.getAttribute('aria-checked')).toBe('true')

      const expectedSetAction = {
        kind: 'set-session-execution-v1' as const,
        session,
        observationId: OWNER_OBS_ID,
        choice: CHOICE_FULL,
      }
      expect(capturedHandle).toBeDefined()
      expect(runtimeApprovalPanelCurrent(capturedHandle!, expectedSetAction)).toBe(true)
      expect(
        runtimeApprovalPanelCurrent(capturedHandle!, {
          kind: 'start-session-continuation-v1',
          pluginId: 'cordisx-conversations',
          sourceLocator: 'b'.repeat(64),
          moduleGeneration: 'gen-1',
          artifactIntegrity: `sha256:${'c'.repeat(64)}`,
          request: makeContinuationReview().action.request,
        }),
      ).toBe(false)

      const confirm = dialog.querySelector<HTMLButtonElement>('[data-session-execution-confirm="true"]')!
      expect(confirm.disabled).toBe(false)
      expect(confirm.dataset.elevated).toBe('true')

      // Untrusted synthetic clicks in JSDOM MUST NOT dispatch set-session-execution-v1.
      const syntheticClick = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })
      expect(syntheticClick.isTrusted).toBe(false)
      await act(async () => {
        confirm.dispatchEvent(syntheticClick)
      })
      expect(consumeRuntimeApprovalClick(capturedHandle!, syntheticClick, expectedSetAction)).toBe(false)
      expect(calls).toEqual([{ kind: 'get-session-execution-v1', session, observationId: OBS_ID }])

      // Escape closes dialog and restores focus to trigger.
      await act(async () => {
        dom.window.document
          .querySelector('.cxhd-dialog')!
          .dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      await act(async () => {
        await Promise.resolve()
      })
      expect(dom.window.document.querySelector('[data-session-execution-review="true"]')).toBeNull()
      expect(dom.window.document.activeElement).toBe(trigger)
    } finally {
      await act(async () => root.unmount())
      runtime.dispose()
      dom.window.close()
    }
  })

  it('keeps SSH / read-only sessions strictly read-only and leaves missing reviewer policies unmatched', async () => {
    const dom = installDom()
    const {
      React,
      act,
      createRoot,
      installSharedReactRuntime,
      SessionExecutionReviewDialog,
    } = await loadRendererModules()
    const runtime = installSharedReactRuntime(dom.window.document)
    const { SessionExecutionPolicyControl } = runtime.ui
    const sshSession = { providerId: 'codex-ssh', remoteSessionId: 'ssh-sess-1' }
    const sshPolicy: PlatformExecutionPolicyV1 = {
      contract: 'cordisx.platform-execution-policy/v1',
      schemaVersion: 1,
      access: 'observed',
      review: { observationId: OBS_ID },
      scope: 'workspace-write',
      approval: 'on-request',
      reviewer: 'user',
    }
    const missingReviewerSession = { providerId: 'codex', remoteSessionId: 'sess-unmatched' }
    const missingReviewerPolicy: PlatformExecutionPolicyV1 = {
      contract: 'cordisx.platform-execution-policy/v1',
      schemaVersion: 1,
      access: 'observed',
      review: { observationId: OBS_ID },
      scope: 'workspace-write',
      approval: 'on-request',
      networkAccess: false,
    }
    const choices: readonly SessionExecutionChoice[] = [
      { id: CHOICE_ASK, labelKind: 'ask-user', scope: 'workspace-write', approval: 'on-request', reviewer: 'user' },
      { id: CHOICE_FULL, labelKind: 'full-access', scope: 'full-access', approval: 'never', reviewer: 'user' },
    ]
    const calls: unknown[] = []
    const model = {
      runtimeApprovals: async (
        operation: { readonly kind: string; readonly session?: { readonly remoteSessionId: string } },
      ) => {
        calls.push(operation)
        if (operation.session?.remoteSessionId === 'ssh-sess-1') {
          return {
            status: 'applied' as const,
            sessionExecutionReview: {
              status: 'ready' as const,
              session: sshSession,
              observationId: OWNER_OBS_ID,
              current: sshPolicy,
              choices: [],
            },
          }
        }
        return {
          status: 'applied' as const,
          sessionExecutionReview: {
            status: 'ready' as const,
            session: missingReviewerSession,
            observationId: OWNER_OBS_ID,
            current: missingReviewerPolicy,
            choices,
          },
        }
      },
    } as unknown as ManagerModel
    const root = createRoot(dom.window.document.getElementById('root')!)

    try {
      // 1. SSH / empty choices: strictly read-only, no confirm button, separate unobserved network.
      await act(async () => {
        root.render(
          React.createElement(
            React.Fragment,
            null,
            React.createElement(SessionExecutionPolicyControl, {
              session: sshSession,
              policy: sshPolicy,
              locale: 'en',
            }),
            React.createElement(SessionExecutionReviewDialog, {
              model,
              locale: 'en',
              document: dom.window.document,
            }),
          ),
        )
      })
      await act(async () => {
        dom.window.document.querySelector<HTMLButtonElement>('.cxr-exec-policy-trigger')!.click()
      })
      const sshDialog = dom.window.document.querySelector('[data-session-execution-review="true"]')!
      expect(sshDialog.querySelector('[data-session-execution-confirm="true"]')).toBeNull()
      expect(sshDialog.textContent).toContain('Read-only observation')
      expect(sshDialog.querySelector('[data-observed-network="unobserved"]')?.textContent).toBe('Unobserved')
      await act(async () => {
        dom.window.document
          .querySelector('.cxhd-dialog')!
          .dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })

      // 2. Missing reviewer: stays unmatched, shows 未观测 reviewer & 禁止 network, untrusted click cannot submit.
      await act(async () => {
        root.render(
          React.createElement(
            React.Fragment,
            null,
            React.createElement(SessionExecutionPolicyControl, {
              session: missingReviewerSession,
              policy: missingReviewerPolicy,
              locale: 'zh-CN',
            }),
            React.createElement(SessionExecutionReviewDialog, {
              model,
              locale: 'zh-CN',
              document: dom.window.document,
            }),
          ),
        )
      })
      await act(async () => {
        dom.window.document.querySelector<HTMLButtonElement>('.cxr-exec-policy-trigger')!.click()
      })
      const dialog = dom.window.document.querySelector('[data-session-execution-review="true"]')!
      expect(dialog.querySelector('[data-observed-reviewer="unobserved"]')?.textContent).toBe('未观测')
      expect(dialog.querySelector('[data-observed-network="false"]')?.textContent).toBe('禁止')
      expect(dialog.querySelector('[data-choice-unmatched="true"]')).not.toBeNull()
      const radios = [...dialog.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
      expect(radios.every(radio => radio.getAttribute('aria-checked') === 'false')).toBe(true)
      expect(dialog.querySelector('[data-session-execution-confirm="true"]')).toBeNull()

      await act(async () => {
        radios[1]!.click()
      })
      const confirm = dialog.querySelector<HTMLButtonElement>('[data-session-execution-confirm="true"]')!
      expect(confirm.disabled).toBe(false)
      await act(async () => {
        confirm.click()
      })
      expect(calls.filter(c => (c as { kind?: string }).kind === 'set-session-execution-v1')).toHaveLength(0)
    } finally {
      await act(async () => root.unmount())
      runtime.dispose()
      dom.window.close()
    }
  })

  it('registers continuation presenter, displays only actually sent subset categories, rejects untrusted clicks, and blocks out-of-bounds disclosures', async () => {
    const dom = installDom()
    const {
      React,
      act,
      createRoot,
      ContinuationReviewDialog,
      continuationReviewPresenter,
    } = await loadRendererModules()
    const root = createRoot(dom.window.document.getElementById('root')!)

    try {
      await act(async () => {
        root.render(React.createElement(ContinuationReviewDialog, { locale: 'zh-CN', document: dom.window.document }))
      })
      const presenter = continuationReviewPresenter()
      expect(typeof presenter).toBe('function')

      // 1. Valid non-empty subset: UI lists ONLY requested categories (user-text, assistant-text), never unsent plan/command.
      const subsetSubmit = vi.fn()
      const subsetReview = makeContinuationReview({
        disclosedCategories: ['user-text', 'assistant-text', 'plan', 'command'],
        requestedCategories: ['user-text', 'assistant-text'],
        submit: subsetSubmit,
      })
      let subsetPromise!: ReturnType<NonNullable<typeof presenter>>
      await act(async () => {
        subsetPromise = presenter!(subsetReview)
      })
      const panel = dom.window.document.querySelector('[data-continuation-review="true"]')!
      expect(panel.querySelector('.cxr-review-scroll')?.parentElement).toBe(panel)
      expect(panel.textContent).toContain('Claude Code')
      expect(panel.textContent).toContain('claude-sonnet-4')
      expect(panel.textContent).toContain(DIGEST)
      const sentBlock = panel.querySelector('[data-continuation-categories="true"]')!
      expect(sentBlock.textContent).toContain('用户消息文本')
      expect(sentBlock.textContent).toContain('助手回复文本')
      expect(sentBlock.textContent).not.toContain('计划记录')
      expect(sentBlock.textContent).not.toContain('命令记录')
      expect(panel.querySelector('[data-continuation-omitted="true"]')?.textContent).toContain('附件')

      const confirmBtn = panel.querySelector<HTMLButtonElement>('[data-continuation-review-confirm="true"]')!
      expect(confirmBtn.closest('.cxhd-actions')?.parentElement).toBe(panel)
      expect(confirmBtn.disabled).toBe(false)

      // Untrusted synthetic click in JSDOM MUST NOT invoke submit.
      await act(async () => {
        confirmBtn.click()
      })
      expect(subsetSubmit).not.toHaveBeenCalled()

      // Escape cancels cleanly with closed rejected result carrying exact operationId.
      await act(async () => {
        dom.window.document
          .querySelector('.cxhd-dialog')!
          .dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      expect(await subsetPromise).toEqual({
        ok: true,
        value: {
          contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
          state: 'rejected',
          operationId: 'op-123',
          code: 'permission-denied',
        },
      })

      // 2. Out-of-bounds requested category ('tool' not in disclosure) blocks confirmation & omits unverified chips.
      const invalidSubmit = vi.fn()
      const invalidReview = makeContinuationReview({
        disclosedCategories: ['user-text', 'assistant-text'],
        requestedCategories: ['user-text', 'tool'],
        submit: invalidSubmit,
      })
      let invalidPromise!: ReturnType<NonNullable<typeof presenter>>
      await act(async () => {
        invalidPromise = presenter!(invalidReview)
      })
      const invalidPanel = dom.window.document.querySelector('[data-continuation-review="true"]')!
      expect(invalidPanel.querySelector('[role="alert"]')).not.toBeNull()
      expect(invalidPanel.querySelector('[data-continuation-categories="true"]')).toBeNull()
      const disabledConfirm = invalidPanel.querySelector<HTMLButtonElement>(
        '[data-continuation-review-confirm="true"]',
      )!
      expect(disabledConfirm.disabled).toBe(true)

      await act(async () => {
        const cancelBtn = [...invalidPanel.querySelectorAll<HTMLButtonElement>('button')].find(
          btn => btn.textContent === '取消',
        )!
        cancelBtn.click()
      })
      expect(invalidSubmit).not.toHaveBeenCalled()
      expect(await invalidPromise).toEqual({
        ok: true,
        value: {
          contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
          state: 'rejected',
          operationId: 'op-123',
          code: 'permission-denied',
        },
      })

      // 3. Pre-dispatch signal abort settles as closed rejected and closes dialog.
      const abortController = new AbortController()
      let abortPromise!: ReturnType<NonNullable<typeof presenter>>
      await act(async () => {
        abortPromise = presenter!(makeContinuationReview({ signal: abortController.signal }))
      })
      await act(async () => {
        abortController.abort()
      })
      expect(await abortPromise).toEqual({
        ok: true,
        value: {
          contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
          state: 'rejected',
          operationId: 'op-123',
          code: 'permission-denied',
        },
      })
      expect(dom.window.document.querySelector('[data-continuation-review="true"]')).toBeNull()
    } finally {
      await act(async () => root.unmount())
      expect(continuationReviewPresenter()).toBeUndefined()
      dom.window.close()
    }
  })
})
