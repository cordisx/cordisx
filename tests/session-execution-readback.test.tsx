import type { PlatformExecutionPolicyV1 } from '@cordisx/protocol/platform-execution-policy/v1'
import { JSDOM } from 'jsdom'
import { afterEach, expect, it, vi } from 'vitest'
import type { ManagerModel } from '../packages/cli/src/renderer/manager.js'
import type { SessionExecutionChoice } from '../packages/cli/src/session-execution-review.js'

const globals = Object.fromEntries(
  [
    'window',
    'document',
    'HTMLElement',
    'HTMLButtonElement',
    'Element',
    'Node',
    'Event',
    'MouseEvent',
    'KeyboardEvent',
    'IS_REACT_ACT_ENVIRONMENT',
  ].map(key => [key, Reflect.get(globalThis, key)]),
)

const OBS_1 = '11111111-1111-4111-8111-111111111111'
const OBS_2 = '22222222-2222-4222-8222-222222222222'
const OBS_3 = '33333333-3333-4333-8333-333333333333'
const CHOICE_ASK_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const CHOICE_FULL_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'
const CHOICE_ASK_2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
const CHOICE_FULL_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'

afterEach(() => {
  for (const [key, value] of Object.entries(globals)) {
    if (value === undefined) Reflect.deleteProperty(globalThis, key)
    else Reflect.set(globalThis, key, value)
  }
})

it('refreshes trigger display and observation nonce after applying a permission choice so consecutive changes succeed', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://example.test/',
  })
  Object.defineProperty(dom.window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
  })
  Object.defineProperty(dom.window.document, 'hidden', { configurable: true, value: false })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  })

  vi.resetModules()
  const [React, { createRoot }, { SessionExecutionPolicyControl }, { SessionExecutionReviewDialog }, {
    consumeRuntimeApprovalClick,
  }] = await Promise.all([
    import('react'),
    import('react-dom/client'),
    import('../packages/cli/src/renderer/host-ui/SessionExecutionPolicyControl.js'),
    import('../packages/cli/src/renderer/manager/components/SessionExecutionReviewDialog.js'),
    import('../packages/cli/src/renderer/runtime-approval-review.js'),
  ])

  const session = { providerId: 'codex', remoteSessionId: 'thread-1' }
  const askPolicy = (observationId: string): PlatformExecutionPolicyV1 => ({
    contract: 'cordisx.platform-execution-policy/v1',
    schemaVersion: 1,
    access: 'observed',
    scope: 'workspace-write',
    approval: 'on-request',
    reviewer: 'user',
    review: { observationId },
  })
  const fullPolicy = (observationId: string): PlatformExecutionPolicyV1 => ({
    contract: 'cordisx.platform-execution-policy/v1',
    schemaVersion: 1,
    access: 'observed',
    scope: 'full-access',
    approval: 'never',
    reviewer: 'user',
    review: { observationId },
  })

  let backendPolicy: PlatformExecutionPolicyV1 = askPolicy(OBS_1)
  const setCalls: Array<{ observationId: string; choice: string }> = []
  const choicesFor = (obsId: string): readonly SessionExecutionChoice[] =>
    obsId === OBS_1
      ? [
        {
          id: CHOICE_ASK_1,
          labelKind: 'ask-user',
          scope: 'workspace-write',
          approval: 'on-request',
          reviewer: 'user',
          selected: true,
        },
        { id: CHOICE_FULL_1, labelKind: 'full-access', scope: 'full-access', approval: 'never', reviewer: 'user' },
      ]
      : [
        { id: CHOICE_ASK_2, labelKind: 'ask-user', scope: 'workspace-write', approval: 'on-request', reviewer: 'user' },
        {
          id: CHOICE_FULL_2,
          labelKind: 'full-access',
          scope: 'full-access',
          approval: 'never',
          reviewer: 'user',
          selected: true,
        },
      ]

  const runtimeApprovals: NonNullable<ManagerModel['runtimeApprovals']> = vi.fn(async (action, handle, event) => {
    if (action.kind === 'get-session-execution-v1') {
      if (action.observationId !== backendPolicy.review?.observationId) {
        return { status: 'applied' as const, sessionExecutionReview: { status: 'changed' as const } }
      }
      return {
        status: 'applied' as const,
        sessionExecutionReview: {
          status: 'ready' as const,
          session,
          observationId: action.observationId,
          current: backendPolicy,
          choices: choicesFor(action.observationId),
        },
      }
    }
    if (action.kind === 'set-session-execution-v1') {
      expect(consumeRuntimeApprovalClick(handle, event, action)).toBe(true)
      if (action.observationId !== backendPolicy.review?.observationId) {
        return { status: 'applied' as const, sessionExecutionReview: { status: 'changed' as const } }
      }
      setCalls.push({ observationId: action.observationId, choice: action.choice })
      if (action.choice === CHOICE_FULL_1) backendPolicy = fullPolicy(OBS_2)
      else if (action.choice === CHOICE_ASK_2) backendPolicy = askPolicy(OBS_3)
      return { status: 'applied' as const, sessionExecutionReview: { status: 'applied-for-next-turn' as const } }
    }
    return { status: 'unavailable' as const }
  })

  function Harness() {
    const [policy, setPolicy] = React.useState<PlatformExecutionPolicyV1>(backendPolicy)
    return React.createElement(
      React.Fragment,
      null,
      React.createElement(SessionExecutionPolicyControl, {
        session,
        policy,
        locale: 'zh-CN',
        onPolicyUpdated: async () => {
          setPolicy(backendPolicy)
        },
      }),
      React.createElement(SessionExecutionReviewDialog, {
        model: { runtimeApprovals } as unknown as ManagerModel,
        locale: 'zh-CN',
        document: dom.window.document,
      }),
    )
  }

  const fireTrustedClick = (button: HTMLButtonElement) => {
    const propsKey = Object.keys(button).find(key => key.startsWith('__reactProps$'))!
    const onClick = (button as unknown as Record<string, { onClick?: (e: { nativeEvent: Event }) => void }>)[propsKey]!
      .onClick!
    const base = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })
    const trusted = new Proxy(base, {
      get(target, prop, receiver) {
        if (prop === 'isTrusted') return true
        if (prop === 'target' || prop === 'currentTarget') return button
        if (prop === 'composedPath') return () => [button]
        const val = Reflect.get(target, prop, receiver)
        return typeof val === 'function' ? val.bind(target) : val
      },
    })
    onClick({ nativeEvent: trusted })
  }

  const root = createRoot(dom.window.document.getElementById('root')!)
  try {
    await React.act(async () => {
      root.render(React.createElement(Harness))
    })
    const trigger = dom.window.document.querySelector<HTMLButtonElement>('.cxr-exec-policy-trigger')!
    expect(trigger.dataset.permissionPreset).toBe('ask')

    // Open menu
    await React.act(async () => {
      trigger.click()
    })
    const fullBtn = dom.window.document.querySelector<HTMLButtonElement>(`[data-choice-id="${CHOICE_FULL_1}"]`)!
    expect(fullBtn).toBeTruthy()

    // Select full-access with trusted click
    await React.act(async () => {
      fireTrustedClick(fullBtn)
    })

    // Trigger updates immediately to full-access, AND menu refreshes choices against OBS_2!
    expect(trigger.dataset.permissionPreset).toBe('full-access')
    expect(trigger.dataset.fullAccess).toBe('true')
    const askBtn2 = dom.window.document.querySelector<HTMLButtonElement>(`[data-choice-id="${CHOICE_ASK_2}"]`)!
    expect(askBtn2).toBeTruthy()

    // Immediately switch back to ask-user without closing the menu — must succeed with OBS_2!
    await React.act(async () => {
      fireTrustedClick(askBtn2)
    })

    expect(setCalls).toEqual([
      { observationId: OBS_1, choice: CHOICE_FULL_1 },
      { observationId: OBS_2, choice: CHOICE_ASK_2 },
    ])
    expect(trigger.dataset.permissionPreset).toBe('ask')
    expect(trigger.dataset.fullAccess).toBeUndefined()
  } finally {
    await React.act(async () => {
      root.unmount()
    })
    dom.window.close()
  }
})
