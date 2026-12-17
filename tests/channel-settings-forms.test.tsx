import React, { act } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { dom, root } from './helpers/host-react-form.js'
import { ChannelSettingsDraft } from '../packages/cli/src/renderer/channel-settings-draft.js'
import { parseChannelConversationPolicy } from '../packages/cli/src/launcher/channel-conversation-policy.js'
import { channelPolicyFormValue } from '../packages/cli/src/renderer/channel-policy-form-model.js'

let ChannelPolicyForm: typeof import('../packages/cli/src/renderer/channel-policy-form.js').ChannelPolicyForm
let ChatExecutionForm: typeof import('../packages/cli/src/renderer/chat-execution-form.js').ChatExecutionForm
let ChannelPolicyWorkflow:
  typeof import('../packages/cli/src/renderer/channel-policy-workflow.js').ChannelPolicyWorkflow
beforeEach(async () => {
  ;({ ChannelPolicyForm } = await import('../packages/cli/src/renderer/channel-policy-form.js'))
  ;({ ChatExecutionForm } = await import('../packages/cli/src/renderer/chat-execution-form.js'))
  ;({ ChannelPolicyWorkflow } = await import('../packages/cli/src/renderer/channel-policy-workflow.js'))
})
const policy = parseChannelConversationPolicy({ enabled: true, autoReply: false })
const signal = () => new AbortController().signal
function button(text: string) {
  const result = [...dom.window.document.querySelectorAll<HTMLElement>('.cxf-form-action-buttons .t-button')].find(
    item => item.textContent?.trim() === text,
  )
  expect(result).toBeDefined()
  return result!
}

describe('real Host Channel settings forms', () => {
  it('uses finite RadioGroups, distinct field/action icons, and retains creation drafts after remount', async () => {
    const draft = new ChannelSettingsDraft(), save = vi.fn(), onResult = vi.fn()
    const initial = {
      contract: 'cordisx.chat-execution-readback/v1' as const,
      schemaVersion: 1 as const,
      profileId: 'test',
      hostGeneration: 'one',
      scope: 'creation-defaults' as const,
      revision: 2,
      settings: {},
      application: 'saved' as const,
    }
    const render = () =>
      root.render(
        <ChatExecutionForm
          initial={initial}
          draft={draft}
          locale="zh-CN"
          signal={signal()}
          read={async () => initial}
          save={save}
          onResult={onResult}
        />,
      )
    await act(async () => render())
    for (const field of ['execution', 'approval', 'workMode', 'network']) {
      expect(dom.window.document.querySelector(`[data-config-path="${field}"] .t-radio-group`)).not.toBeNull()
      expect(dom.window.document.querySelector(`[data-config-path="${field}"] .t-select`)).toBeNull()
      expect(
        dom.window.document.querySelector(
          `[data-config-path="${field}"] .cxf-segmented-option-label .cordisx-host-icon`,
        ),
      ).not.toBeNull()
      const fieldLabel = dom.window.document.querySelector(`[data-config-path="${field}"] .cxf-field-label`)!
      expect(fieldLabel.firstElementChild?.getAttribute('data-host-form-action')).toBe('field-actions')
    }
    expect(dom.window.document.querySelector('.cxf-form-actions')).toBeNull()
    await act(async () => draft.change({ ...draft.snapshot().value, approval: 'never' }))
    await act(async () => root.render(null))
    await act(async () => render())
    expect(draft.snapshot().value.approval).toBe('never')
    expect(save).not.toHaveBeenCalled()
  })

  it('renders only the selected policy section and keeps another tabs pending changes on undo', async () => {
    const draft = new ChannelSettingsDraft(),
      save = vi.fn(async () => ({ status: 'applied' as const, code: 'APPLIED' }))
    const props = {
      policy,
      draft,
      workflowFields: true,
      locale: 'zh-CN',
      signal: signal(),
      save,
      refresh: async () => policy,
      onResult: vi.fn(),
    }
    await act(async () => root.render(<ChannelPolicyForm {...props} section="messages" />))
    expect(dom.window.document.querySelector('[data-config-path="groupReception"] .t-radio-group')).not.toBeNull()
    expect(dom.window.document.querySelector('[data-config-path="groups"]')).toBeNull()
    expect(dom.window.document.querySelector('[data-config-path="sidebarGrouping"]')).toBeNull()
    await act(async () =>
      draft.change({ ...draft.snapshot().value, autoReply: true, sidebarGrouping: 'custom', sidebarGroup: 'New group' })
    )
    await act(async () => root.render(null))
    await act(async () => root.render(<ChannelPolicyForm {...props} section="organization" />))
    expect(dom.window.document.querySelector('[data-config-path="autoReply"]')).toBeNull()
    expect(dom.window.document.querySelector('[data-config-path="sidebarGroup"] input')).not.toBeNull()
    await act(async () => button('撤销修改').click())
    expect(draft.snapshot().value.autoReply).toBe(true)
    expect(draft.snapshot().value.sidebarGrouping).toBe('inherit')
    expect(dom.window.document.querySelector('[data-config-path="sidebarGroup"]')).toBeNull()
    expect(save).not.toHaveBeenCalled()
    expect(draft.snapshot().baseline).toEqual(channelPolicyFormValue(policy, true))
  })

  it('saves one tab against the latest revision, preserves remote fields and refuses a conflicting same-tab change', async () => {
    const { registerManagedConsoleSeat } = await import('../packages/cli/src/renderer/managed-console-seats.js')
    const target = dom.window.document.createElement('div'),
      lifetime = new AbortController(),
      draft = new ChannelSettingsDraft()
    dom.window.document.body.append(target)
    registerManagedConsoleSeat(target, 'channel', lifetime.signal)
    let current = policy, revision = 1
    const run = vi.fn(async (action: string, request: Record<string, unknown>) => {
      if (action === 'policy-set') {
        expect(request.expectedRevision).toBe(revision)
        current = parseChannelConversationPolicy(request.policy)
        revision += 1
      }
      return { status: 'applied' as const, conversationPolicy: { revision, policy: current } }
    })
    const onResult = vi.fn(), authorize = vi.fn(async () => true)
    const workflow = new ChannelPolicyWorkflow({
      document: dom.window.document,
      profileId: 'test',
      hostGeneration: 'one',
      signal: lifetime.signal,
      isCurrent: () => true,
      run: run as never,
    })
    let handle: Awaited<ReturnType<typeof workflow.mount>> | undefined
    try {
      await act(async () => {
        handle = await workflow.mount(
          'channel',
          target,
          { signal: lifetime.signal, onResult },
          () => true,
          authorize,
          true,
          { draft, section: 'messages' },
        )
      })
      expect(handle?.status).toBe('mounted')
      await act(async () =>
        draft.change({
          ...draft.snapshot().value,
          autoReply: true,
          sidebarGrouping: 'custom',
          sidebarGroup: 'Other tab draft',
        })
      )
      current = parseChannelConversationPolicy({ ...current, sidebarGroup: null })
      revision = 2
      const submit = () =>
        target.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }))
      await act(async () => {
        submit()
      })
      expect(current).toMatchObject({ autoReply: true, sidebarGroup: null })
      expect(draft.snapshot()).toMatchObject({
        value: { sidebarGrouping: 'custom', sidebarGroup: 'Other tab draft' },
        baseline: { sidebarGrouping: 'none', sidebarGroup: '' },
        revision: 3,
      })
      expect(authorize).toHaveBeenCalledOnce()
      await act(async () => draft.change({ ...draft.snapshot().value, autoReply: false }))
      current = parseChannelConversationPolicy({ ...current, groupReception: 'all' })
      revision = 4
      await act(async () => {
        submit()
      })
      expect(run.mock.calls.filter(([action]) => action === 'policy-set')).toHaveLength(1)
      expect(onResult).toHaveBeenLastCalledWith({ status: 'conflict', code: 'REVISION_CONFLICT' })
      expect(draft.snapshot().conflict).toBe(true)
    } finally {
      await act(async () => {
        lifetime.abort()
      })
      if (handle?.status === 'mounted') await handle.closed
      target.remove()
    }
  })

  it('renders dispatchMode, progressively discloses coordinator fields, and saves coordinator policy cleanly', async () => {
    const draft = new ChannelSettingsDraft()
    let savedPolicy: ReturnType<typeof parseChannelConversationPolicy> | undefined
    const save = vi.fn(async (submitted: unknown) => {
      savedPolicy = parseChannelConversationPolicy(submitted)
      return { status: 'applied' as const, code: 'APPLIED' }
    })
    const groups = [{ id: 'ops', name: 'Operations', members: [{ userId: 'u-ops' }] }]
    const initialPolicy = parseChannelConversationPolicy({ enabled: true, autoReply: false, groups })
    await act(async () =>
      root.render(
        <ChannelPolicyForm
          policy={initialPolicy}
          draft={draft}
          workflowFields
          section="messages"
          locale="zh-CN"
          signal={signal()}
          save={save}
          refresh={async () => initialPolicy}
          onResult={vi.fn()}
        />,
      )
    )
    expect(dom.window.document.querySelector('[data-config-path="dispatchMode"] .t-radio-group')).not.toBeNull()
    expect(
      dom.window.document.querySelector(
        '[data-config-path="dispatchMode"] .cxf-segmented-option-label .cordisx-host-icon',
      ),
    ).not.toBeNull()
    expect(dom.window.document.querySelector('[data-config-path="dispatchModes"]')).not.toBeNull()
    expect(dom.window.document.querySelector('[data-config-path="dispatchModes"] .cxce-rules-empty')).not.toBeNull()
    expect(dom.window.document.querySelector('[data-config-path="coordinator.defaultRuntime"]')).toBeNull()
    expect(dom.window.document.querySelector('[data-config-path="coordinator.rolePolicies"]')).toBeNull()

    await act(async () =>
      draft.change({
        ...draft.snapshot().value,
        dispatchMode: 'coordinator',
        dispatchModes: [{ adapterId: 'feishu', accountId: '', kinds: ['group'], mode: 'coordinator' }],
        coordinator: {
          defaultRuntime: 'codex',
          defaultProviderId: 'openai',
          defaultModel: 'gpt-5.4',
          rolePolicies: [{
            roleName: 'operator',
            userGroupIds: ['ops'],
            executionTier: 'workspace-write',
            approvalPolicy: 'on-request',
            allowedRuntimes: ['codex'],
            allowedProjectIds: ['proj-ops'],
          }],
        },
      })
    )
    expect(dom.window.document.querySelector('[data-schema-form-group="coordinator"]')).not.toBeNull()
    for (
      const path of [
        'coordinator.defaultRuntime',
        'coordinator.defaultProviderId',
        'coordinator.defaultModel',
        'coordinator.rolePolicies',
      ]
    ) {
      expect(dom.window.document.querySelector(`[data-config-path="${path}"]`)).not.toBeNull()
    }
    expect(
      dom.window.document.querySelector<HTMLInputElement>('[data-config-path="coordinator.defaultProviderId"] input')
        ?.placeholder,
    ).toContain('openai')
    expect(
      dom.window.document.querySelector<HTMLInputElement>('[data-config-path="coordinator.defaultModel"] input')
        ?.placeholder,
    ).toContain('gpt-5.4')

    const dispatchCard = dom.window.document.querySelector('[data-config-path="dispatchModes"] .cxce-rule-card')!
    expect(dispatchCard.textContent).toContain('协调器并行')
    expect(dispatchCard.textContent).toContain('飞书')
    expect(dispatchCard.textContent).toContain('群聊')
    expect(dispatchCard.textContent).not.toContain('账号 ID:')

    const roleCard = dom.window.document.querySelector('[data-config-path="coordinator.rolePolicies"] .cxce-rule-card')!
    expect(roleCard.textContent).toContain('operator')
    expect(roleCard.textContent).toContain('工作区可写')
    expect(roleCard.textContent).toContain('按需询问')
    expect(roleCard.textContent).not.toContain('workspace-write')
    await act(async () => {
      roleCard.querySelector<HTMLButtonElement>('.cxce-rule-toggle')!.click()
    })
    expect(roleCard.querySelector('[data-rule-details="true"]')?.textContent).toContain('proj-ops')

    await act(async () => {
      dom.window.document.querySelector('form')!.dispatchEvent(
        new dom.window.Event('submit', { bubbles: true, cancelable: true }),
      )
    })
    expect(save).toHaveBeenCalledOnce()
    expect(savedPolicy).toMatchObject({
      dispatchMode: 'coordinator',
      dispatchModes: [{ adapterId: 'feishu', kinds: ['group'], mode: 'coordinator' }],
      coordinator: {
        defaultRuntime: 'codex',
        defaultProviderId: 'openai',
        defaultModel: 'gpt-5.4',
        rolePolicies: [{
          roleName: 'operator',
          userGroupIds: ['ops'],
          executionTier: 'workspace-write',
          approvalPolicy: 'on-request',
          allowedRuntimes: ['codex'],
          allowedProjectIds: ['proj-ops'],
        }],
      },
    })
  })
})
