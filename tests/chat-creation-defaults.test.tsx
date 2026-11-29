import React, { act } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { dom, root } from './helpers/host-react-form.js'
import { managerModel, managerRouter, managerSnapshot } from './helpers/react-manager.js'
import { registerChannelSettingsDestination } from '../packages/cli/src/renderer/channel-settings-destination.js'
import { primaryFor } from '../packages/cli/src/renderer/manager/model/routes.js'
import { managerHeaderBackRoute } from '../packages/cli/src/renderer/manager/model/header-navigation.js'
import { BrowserChannelActionsBridge } from '../packages/cli/src/renderer/channel-actions-binding.js'

vi.mock('../packages/cli/src/renderer/host-ui/BrandMark.js', () => ({ BrandMark: () => <span /> }))

let Navigation: typeof import('../packages/cli/src/renderer/manager/components/Navigation.js').Navigation
let ChatCreationDefaultsAction:
  typeof import('../packages/cli/src/renderer/manager/components/ChatCreationDefaultsAction.js').ChatCreationDefaultsAction
let ChatExecutionPage:
  typeof import('../packages/cli/src/renderer/manager/pages/ChatExecutionPage.js').ChatExecutionPage
let ChannelExecutionWorkflow:
  typeof import('../packages/cli/src/renderer/channel-execution-workflow.js').ChannelExecutionWorkflow
beforeEach(async () => {
  ;({ Navigation } = await import('../packages/cli/src/renderer/manager/components/Navigation.js'))
  ;({ ChatCreationDefaultsAction } = await import(
    '../packages/cli/src/renderer/manager/components/ChatCreationDefaultsAction.js'
  ))
  ;({ ChatExecutionPage } = await import('../packages/cli/src/renderer/manager/pages/ChatExecutionPage.js'))
  ;({ ChannelExecutionWorkflow } = await import('../packages/cli/src/renderer/channel-execution-workflow.js'))
})

function channelSettings() {
  const source = 'file:///channel-fixture'
  const snapshot = managerSnapshot({
    plugins: [{ id: 'channel', source, status: 'active' }] as never,
    settingsNavigationItems: [{
      id: 'channel:channels',
      owner: 'channel',
      group: 'after-settings',
      navigationGroup: 'external-accounts',
      title: 'Channels',
      description: '',
      pageTitle: 'Channels',
      pageDescription: '',
      icon: 'host:settings',
      order: 0,
      disabled: false,
      route: { id: 'channels' },
    }],
    navigation: {
      routes: [{
        owner: 'channel',
        id: 'preferences-defaults',
        valid: true,
        authorized: true,
        effectivePointPolicy: 'allow',
        definition: {
          outlet: 'manager.content',
          path: '/manager/channel/preferences/new-chats',
          page: 'preferences-defaults',
        },
      }] as never,
      pages: [{ owner: 'channel', id: 'preferences-defaults' }] as never,
      outlets: [],
    },
  })
  const dispose = registerChannelSettingsDestination(dom.window.document, {
    owner: 'channel',
    source,
    routeId: 'preferences-defaults',
    live: () => true,
  })
  return { snapshot, dispose }
}

describe('Host new-chat defaults independent of Channel settings', () => {
  it('opens general defaults from the model-services icon and keeps Channel navigation independent', async () => {
    const channel = channelSettings(), router = managerRouter()
    try {
      await act(async () =>
        root.render(
          <>
            <Navigation snapshot={channel.snapshot} router={router} />
            <ChatCreationDefaultsAction router={router} locale="en" />
          </>,
        )
      )
      expect(dom.window.document.querySelector('[data-tab="chat-execution"]')).toBeNull()
      const defaults = dom.window.document.querySelector<HTMLButtonElement>('[data-chat-creation-defaults-action]')
      expect(defaults?.getAttribute('aria-label')).toBe('Execution settings and approvals')
      expect(defaults?.querySelector('svg')).not.toBeNull()
      await act(async () => defaults!.click())
      expect(router.openDetail).toHaveBeenLastCalledWith({ kind: 'primary', page: 'model-services' }, {
        kind: 'chat-execution',
      })
      await act(async () =>
        dom.window.document.querySelector<HTMLButtonElement>('[data-settings-navigation-item="channel:channels"]')!
          .click()
      )
      expect(router.navigate).toHaveBeenLastCalledWith({
        kind: 'manager-content',
        id: 'channel:channels',
        reference: { id: 'channels' },
      })
      await act(async () => {
        channel.dispose()
        root.render(<Navigation snapshot={managerSnapshot()} router={managerRouter({ kind: 'chat-execution' })} />)
      })
      expect(dom.window.document.querySelector('[data-tab="model-services"]')?.getAttribute('aria-current')).toBe(
        'page',
      )
      expect(primaryFor({ kind: 'chat-execution' })).toBe('model-services')
      expect(managerHeaderBackRoute({ kind: 'chat-execution' }, undefined, { kind: 'primary', page: 'plugins' }))
        .toEqual({ kind: 'primary', page: 'model-services' })
    } finally {
      channel.dispose()
    }
  })

  it('reads and saves the profile defaults through the Host form with an available Channel settings page', async () => {
    const channel = channelSettings(), lifetime = new AbortController()
    const run = vi.fn(async (action: string, request: Record<string, unknown>) => ({
      status: 'applied' as const,
      execution: {
        revision: action === 'execution-defaults-set' ? 4 : 3,
        settings: action === 'execution-defaults-set' ? request.settings : { execution: 'read-only' },
      },
    }))
    const workflow = new ChannelExecutionWorkflow({
      document: dom.window.document,
      profileId: 'test',
      hostGeneration: 'one',
      lifetime: lifetime.signal,
      run: run as never,
    })
    try {
      const model = managerModel(channel.snapshot, { chatExecution: workflow })
      await act(async () => root.render(<ChatExecutionPage model={model} locale="en" />))
      expect(run).toHaveBeenCalledExactlyOnceWith('execution-defaults', {})
      expect(dom.window.document.querySelector('[data-chat-execution-form="creation-defaults"]')).not.toBeNull()
      expect(dom.window.document.body.textContent).not.toContain('Open Channel settings')
      const plan = [...dom.window.document.querySelectorAll<HTMLElement>(
        '[data-config-path="workMode"] .t-radio-button',
      )].find(button => button.textContent?.trim() === 'Plan')
      expect(plan).toBeDefined()
      await act(async () => plan!.click())
      await act(async () =>
        dom.window.document.querySelector('form')!.dispatchEvent(
          new dom.window.Event('submit', { bubbles: true, cancelable: true }),
        )
      )
      expect(run).toHaveBeenLastCalledWith('execution-defaults-set', {
        expectedRevision: 3,
        settings: expect.objectContaining({ execution: 'read-only', workMode: 'plan' }),
      })
    } finally {
      channel.dispose()
      lifetime.abort()
    }
  })

  it('reports an unavailable Host runtime without sending the user to Channel settings', async () => {
    const channel = channelSettings()
    try {
      await act(async () => root.render(<ChatExecutionPage model={managerModel(channel.snapshot)} locale="en" />))
      expect(dom.window.document.body.textContent).toContain('Execution settings unavailable')
      expect(dom.window.document.body.textContent).not.toContain('Open Channel settings')
    } finally {
      channel.dispose()
    }
  })

  it('shows shared runtime approvals and refuses a synthetic decision click', async () => {
    const channel = channelSettings()
    const previous = globalThis.__cordisxChannelActionsRequestV1
    const sign = vi.fn(async () => ({}))
    const send = vi.fn((payload: string) => {
      const request = JSON.parse(payload) as { requestId: string; operation: { kind: string } }
      globalThis.__cordisxChannelActionsReceiveV1?.(JSON.stringify({
        requestId: request.requestId,
        ok: true,
        value: {
          status: 'applied',
          runtimeApprovals: [{
            id: '12345678-1234-1234-1234-123456789012',
            threadId: 'task',
            turnId: 'turn',
            method: 'acp/permission',
            summary: 'Write project file',
            reason: 'Permission requested',
            sessionApproval: false,
            state: 'pending',
          }],
        },
      }))
    })
    globalThis.__cordisxChannelActionsRequestV1 = send
    const bridge = BrowserChannelActionsBridge.connect('fixture', true, undefined, sign)
    try {
      await act(async () =>
        root.render(
          <ChatExecutionPage
            model={managerModel(channel.snapshot, {
              runtimeApprovals: (operation, handle, event) =>
                bridge.runReviewedRuntimeApproval(operation, handle, event),
            })}
            locale="en"
          />,
        )
      )
      expect(dom.window.document.body.textContent).toContain('Write project file')
      expect(sign).toHaveBeenCalledTimes(1)
      const allow = [...dom.window.document.querySelectorAll<HTMLButtonElement>('button')]
        .find(button => button.textContent?.trim() === 'Allow once')
      expect(allow).toBeDefined()
      await act(async () => allow!.click())
      expect(sign).toHaveBeenCalledTimes(1)
      expect(send).toHaveBeenCalledTimes(1)
      await expect(bridge.runReviewedRuntimeApproval({ kind: 'list' }, {})).rejects.toThrow()
    } finally {
      globalThis.__cordisxChannelActionsRequestV1 = previous
      channel.dispose()
    }
  })

  it('does not sign a synthetic save event in the service-owned settings page', async () => {
    const channel = channelSettings(), lifetime = new AbortController()
    const sign = vi.fn(async () => ({})), send = vi.fn()
    const previous = globalThis.__cordisxChannelActionsRequestV1
    globalThis.__cordisxChannelActionsRequestV1 = send
    const bridge = BrowserChannelActionsBridge.connect('fixture', true, sign)
    const workflow = new ChannelExecutionWorkflow({
      document: dom.window.document,
      profileId: 'test',
      hostGeneration: 'one',
      lifetime: lifetime.signal,
      run: async () => ({ status: 'applied', execution: { status: 'ok', revision: 0, settings: {} } }),
      runReviewedDefaults: (args, event) => bridge.runReviewedExecutionDefaults(args, event),
    })
    try {
      await act(async () =>
        root.render(
          <ChatExecutionPage model={managerModel(channel.snapshot, { chatExecution: workflow })} locale="en" />,
        )
      )
      const plan = [
        ...dom.window.document.querySelectorAll<HTMLElement>('[data-config-path="workMode"] .t-radio-button'),
      ]
        .find(button => button.textContent?.trim() === 'Plan')
      await act(async () => plan!.click())
      const save = [...dom.window.document.querySelectorAll<HTMLButtonElement>('.cxf-form-action-buttons button')]
        .find(button => button.textContent?.trim() === 'Save')
      expect(save).toBeDefined()
      await act(async () => save!.click())
      expect(sign).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
    } finally {
      globalThis.__cordisxChannelActionsRequestV1 = previous
      channel.dispose()
      lifetime.abort()
    }
  })

  it('refreshes service defaults and preserves a local draft when the other client changes them', async () => {
    const channel = channelSettings(), lifetime = new AbortController()
    let revision = 0
    let settings: Record<string, unknown> = { workMode: 'default' }
    const workflow = new ChannelExecutionWorkflow({
      document: dom.window.document,
      profileId: 'test',
      hostGeneration: 'one',
      lifetime: lifetime.signal,
      run: async () => ({ status: 'applied', execution: { status: 'ok', revision, settings } }),
      runReviewedDefaults: async () => ({ status: 'unavailable' }),
    })
    try {
      vi.useFakeTimers()
      await act(async () =>
        root.render(
          <ChatExecutionPage model={managerModel(channel.snapshot, { chatExecution: workflow })} locale="en" />,
        )
      )
      revision = 1
      settings = { workMode: 'plan' }
      await act(async () => await vi.advanceTimersByTimeAsync(5_000))
      expect(
        dom.window.document.querySelector<HTMLInputElement>('[data-config-path="workMode"] [aria-label="Plan"] input')
          ?.checked,
      )
        .toBe(true)
      const execute = [
        ...dom.window.document.querySelectorAll<HTMLElement>('[data-config-path="workMode"] .t-radio-button'),
      ]
        .find(button => button.textContent?.trim() === 'Execute')
      await act(async () => execute!.click())
      revision = 2
      settings = { workMode: 'plan', effort: 'high' }
      await act(async () => await vi.advanceTimersByTimeAsync(5_000))
      expect(dom.window.document.body.textContent).toContain('Settings changed. Refresh to retain this draft.')
      expect(
        dom.window.document.querySelector<HTMLInputElement>(
          '[data-config-path="workMode"] [aria-label="Execute"] input',
        )
          ?.checked,
      )
        .toBe(true)
    } finally {
      vi.useRealTimers()
      channel.dispose()
      lifetime.abort()
    }
  })
})
