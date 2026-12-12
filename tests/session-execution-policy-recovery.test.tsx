import type { PlatformExecutionPolicyV1 } from '@cordisx/protocol/platform-execution-policy/v1'
import { JSDOM } from 'jsdom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ManagerModel } from '../packages/cli/src/renderer/manager.js'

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

const OBS_ID = '11111111-1111-4111-8111-111111111111'
const OWNER_OBS_ID = '22222222-2222-4222-8222-222222222222'
const SESSION = { providerId: 'codex', remoteSessionId: 'ended-local-1' } as const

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
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  return dom
}

async function loadModules() {
  vi.resetModules()
  const [React, { createRoot }, { installSharedReactRuntime }, { SessionExecutionReviewDialog }] = await Promise.all([
    import('react'),
    import('react-dom/client'),
    import('../packages/cli/src/renderer/react-runtime.js'),
    import('../packages/cli/src/renderer/manager/components/SessionExecutionReviewDialog.js'),
  ])
  return { React, act: React.act, createRoot, installSharedReactRuntime, SessionExecutionReviewDialog }
}

afterEach(() => {
  globalThis.__cordisxSharedReactRuntime?.dispose()
  Object.assign(globalThis, globals)
})

describe('SessionExecutionPolicyControl observation recovery (JSDOM unit checks)', () => {
  it('shows recovery button only inside the opened popover when eligible, guards double-click, and opens Host review after fresh observation', async () => {
    const dom = installDom()
    const { React, act, createRoot, installSharedReactRuntime, SessionExecutionReviewDialog } = await loadModules()
    const runtime = installSharedReactRuntime(dom.window.document)
    const { SessionExecutionPolicyControl } = runtime.ui
    const root = createRoot(dom.window.document.getElementById('root')!)

    const freshObserved: PlatformExecutionPolicyV1 = {
      contract: 'cordisx.platform-execution-policy/v1',
      schemaVersion: 1,
      access: 'observed',
      review: { observationId: OBS_ID },
      scope: 'read-only',
      approval: 'on-request',
      reviewer: 'user',
      networkAccess: false,
      profileKind: 'built-in',
    }
    const reviewCalls: unknown[] = []
    const model = {
      runtimeApprovals: async (operation: unknown) => {
        reviewCalls.push(operation)
        return {
          status: 'applied' as const,
          sessionExecutionReview: {
            status: 'ready' as const,
            session: SESSION,
            observationId: OWNER_OBS_ID,
            current: freshObserved,
            choices: [],
          },
        }
      },
    } as unknown as ManagerModel

    let resolveRequest!: () => void
    const onRequest = vi.fn(
      () =>
        new Promise<void>(resolve => {
          resolveRequest = resolve
        }),
    )

    try {
      // 1. No recovery prop (SSH / ACP / archived / old Host): no recovery button even when popover is open.
      await act(async () => {
        root.render(
          React.createElement(SessionExecutionPolicyControl, { session: SESSION, policy: undefined, locale: 'zh-CN' }),
        )
      })
      expect(dom.window.document.querySelector('[data-execution-policy-recovery="true"]')).toBeNull()
      await act(async () => {
        dom.window.document.querySelector<HTMLButtonElement>('.cxr-exec-policy-trigger')!.click()
      })
      expect(dom.window.document.querySelector('.cxr-exec-policy-popover')).not.toBeNull()
      expect(dom.window.document.querySelector('[data-execution-policy-recovery="true"]')).toBeNull()

      // Close via Escape and verify focus returns to trigger.
      const trigger = dom.window.document.querySelector<HTMLButtonElement>('.cxr-exec-policy-trigger')!
      await act(async () => {
        dom.window.document
          .querySelector('.cxr-exec-policy-popover')!
          .dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      await act(async () => {
        await Promise.resolve()
      })
      expect(dom.window.document.querySelector('.cxr-exec-policy-popover')).toBeNull()
      expect(dom.window.document.activeElement).toBe(trigger)

      // 2. Eligible session: recovery button stays hidden until popover is opened.
      const renderTree = (
        props: {
          readonly policy?: PlatformExecutionPolicyV1
          readonly disabled?: boolean
          readonly recoveryState?: 'idle' | 'pending' | 'rejected' | 'unconfirmed'
          readonly recoveryMessage?: string
          readonly allowRequest?: boolean
          readonly session?: { readonly providerId: string; readonly remoteSessionId: string }
        },
      ) =>
        React.createElement(
          React.Fragment,
          null,
          React.createElement(SessionExecutionPolicyControl, {
            session: props.session ?? SESSION,
            policy: props.policy,
            locale: 'zh-CN',
            disabled: props.disabled,
            observationRecovery: props.policy
              ? undefined
              : {
                state: props.recoveryState ?? 'idle',
                ...(props.recoveryMessage ? { message: props.recoveryMessage } : {}),
                disabled: props.disabled,
                ...(props.allowRequest === false ? {} : { onRequest }),
              },
          }),
          React.createElement(SessionExecutionReviewDialog, { model, locale: 'zh-CN', document: dom.window.document }),
        )

      await act(async () => {
        root.render(renderTree({}))
      })
      expect(dom.window.document.querySelector('[data-execution-policy-recovery="true"]')).toBeNull()

      await act(async () => {
        dom.window.document.querySelector<HTMLButtonElement>('.cxr-exec-policy-trigger')!.click()
      })
      const recoverBtn = dom.window.document.querySelector<HTMLButtonElement>(
        '[data-execution-policy-recovery="true"]',
      )!
      expect(recoverBtn).not.toBeNull()
      expect(recoverBtn.textContent).toBe('恢复会话并读取设置')

      // Click once + rapid duplicate click -> invoked only once; popover stays open while pending + disabled.
      await act(async () => {
        recoverBtn.click()
        recoverBtn.click()
      })
      expect(onRequest).toHaveBeenCalledTimes(1)
      await act(async () => {
        root.render(renderTree({ disabled: true, recoveryState: 'pending' }))
      })
      const pendingBtn = dom.window.document.querySelector<HTMLButtonElement>(
        '[data-execution-policy-recovery="true"]',
      )!
      expect(pendingBtn).not.toBeNull()
      expect(pendingBtn.disabled).toBe(true)
      expect(pendingBtn.getAttribute('aria-busy')).toBe('true')
      expect(pendingBtn.textContent).toBe('正在恢复并读取设置…')

      // Finish pending promise with an unconfirmed message and no request callback -> honest feedback, no fake button.
      await act(async () => {
        resolveRequest()
        await Promise.resolve()
      })
      await act(async () => {
        root.render(
          renderTree({
            disabled: false,
            recoveryState: 'unconfirmed',
            recoveryMessage: '已请求恢复会话，但尚未读回新的原生权限观察。',
            allowRequest: false,
          }),
        )
      })
      expect(dom.window.document.querySelector('[data-execution-policy-recovery="true"]')).toBeNull()
      expect(
        dom.window.document.querySelector('[data-execution-policy-recovery-state="unconfirmed"]')?.textContent,
      ).toContain('尚未读回新的原生权限观察')

      // 3. Fresh observed policy arrives: popover renders real settings and lets user open Host trusted dialog.
      await act(async () => {
        root.render(renderTree({ policy: freshObserved, disabled: false }))
      })
      expect(dom.window.document.querySelector('[data-execution-policy-recovery="true"]')).toBeNull()
      const popover = dom.window.document.querySelector('.cxr-exec-policy-popover')!
      expect(popover.querySelector('dl')).toBeNull()
      expect(popover.querySelector('.cxr-exec-policy-pop-head')).toBeNull()
      expect(popover.getAttribute('aria-label')).toBe('执行与审批权限')
      expect(popover.textContent).not.toContain('执行与审批权限')
      expect(popover.textContent).not.toContain('当前原生观察')

      const openReviewBtn = popover.querySelector<HTMLButtonElement>('[data-execution-policy-open-review="true"]')!
      expect(openReviewBtn).not.toBeNull()
      expect(openReviewBtn.textContent).toBe('核对或修改权限…')
      await act(async () => {
        openReviewBtn.click()
      })
      expect(dom.window.document.querySelector('.cxr-exec-policy-popover')).toBeNull()
      expect(dom.window.document.querySelector('[data-session-execution-review="true"]')).not.toBeNull()
      expect(reviewCalls).toEqual([{ kind: 'get-session-execution-v1', session: SESSION, observationId: OBS_ID }])
    } finally {
      await act(async () => root.unmount())
      runtime.dispose()
      dom.window.close()
    }
  })

  it('renders English recovery copy and closes popover when session identity changes', async () => {
    const dom = installDom()
    const { React, act, createRoot, installSharedReactRuntime } = await loadModules()
    const runtime = installSharedReactRuntime(dom.window.document)
    const { SessionExecutionPolicyControl } = runtime.ui
    const root = createRoot(dom.window.document.getElementById('root')!)

    try {
      await act(async () => {
        root.render(
          React.createElement(SessionExecutionPolicyControl, {
            session: SESSION,
            locale: 'en',
            observationRecovery: { state: 'idle', onRequest: vi.fn() },
          }),
        )
      })
      await act(async () => {
        dom.window.document.querySelector<HTMLButtonElement>('.cxr-exec-policy-trigger')!.click()
      })
      expect(
        dom.window.document.querySelector('[data-execution-policy-recovery="true"]')?.textContent,
      ).toBe('Resume session and read settings')

      // Switching session closes the popover so stale state never leaks across chats.
      await act(async () => {
        root.render(
          React.createElement(SessionExecutionPolicyControl, {
            session: { providerId: 'codex', remoteSessionId: 'other-session-2' },
            locale: 'en',
            observationRecovery: { state: 'idle', onRequest: vi.fn() },
          }),
        )
      })
      expect(dom.window.document.querySelector('.cxr-exec-policy-popover')).toBeNull()
    } finally {
      await act(async () => root.unmount())
      runtime.dispose()
      dom.window.close()
    }
  })
})
