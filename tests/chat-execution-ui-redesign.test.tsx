import { readFileSync } from 'node:fs'
import React, { act } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { dom, root } from './helpers/host-react-form.js'
import { managerModel, managerRouter, managerSnapshot } from './helpers/react-manager.js'
import { ChannelSettingsDraft } from '../packages/cli/src/renderer/channel-settings-draft.js'

vi.mock('../packages/cli/src/renderer/host-ui/BrandMark.js', () => ({ BrandMark: () => <span /> }))

let ChatExecutionForm: typeof import('../packages/cli/src/renderer/chat-execution-form.js').ChatExecutionForm
let ChannelTaskSettingsForm:
  typeof import('../packages/cli/src/renderer/channel-task-settings-form.js').ChannelTaskSettingsForm
let RuntimeApprovalsPanel:
  typeof import('../packages/cli/src/renderer/manager/pages/RuntimeApprovalsPanel.js').RuntimeApprovalsPanel
let ManagerHeader: typeof import('../packages/cli/src/renderer/manager/components/ManagerHeader.js').ManagerHeader

beforeEach(async () => {
  ;({ ChatExecutionForm } = await import('../packages/cli/src/renderer/chat-execution-form.js'))
  ;({ ChannelTaskSettingsForm } = await import('../packages/cli/src/renderer/channel-task-settings-form.js'))
  ;({ RuntimeApprovalsPanel } = await import('../packages/cli/src/renderer/manager/pages/RuntimeApprovalsPanel.js'))
  ;({ ManagerHeader } = await import('../packages/cli/src/renderer/manager/components/ManagerHeader.js'))
})

describe('/manager/chat-execution UI polish and ManagerHeader back button', () => {
  it('renders reasoning effort as preset segmented pills and preserves unknown custom values', async () => {
    const save = vi.fn(async (settings, revision) => ({
      contract: 'cordisx.chat-execution-readback/v1' as const,
      schemaVersion: 1 as const,
      profileId: 'test',
      hostGeneration: 'one',
      scope: 'creation-defaults' as const,
      revision: revision + 1,
      settings,
      application: 'saved' as const,
    }))
    const initial = {
      contract: 'cordisx.chat-execution-readback/v1' as const,
      schemaVersion: 1 as const,
      profileId: 'test',
      hostGeneration: 'one',
      scope: 'creation-defaults' as const,
      revision: 1,
      settings: { effort: 'custom-tier' },
      application: 'saved' as const,
    }
    await act(async () =>
      root.render(
        <ChatExecutionForm
          initial={initial}
          locale="zh-CN"
          signal={new AbortController().signal}
          read={async () => initial}
          save={save}
          onResult={() => {}}
        />,
      )
    )
    const effortField = dom.window.document.querySelector('[data-config-path="effort"]')!
    expect(effortField.querySelector('.t-radio-group')).not.toBeNull()
    expect(effortField.querySelector('input[type="text"]')).toBeNull()
    const labels = [...effortField.querySelectorAll('.t-radio-button')].map(el => el.textContent?.trim())
    expect(labels).toEqual(['继承', '低', '中', '高', '超高', '最高', 'custom-tier'])

    expect(dom.window.document.querySelector('.cxf-form-actions')).toBeNull()
    const effortLabel = effortField.querySelector('.cxf-field-label')!
    const effortTrigger = effortLabel.querySelector('[data-host-form-action="field-actions"]')!
    expect(effortTrigger).not.toBeNull()
    expect(effortLabel.firstElementChild).toBe(effortTrigger)
    expect(effortTrigger.getAttribute('data-host-form-action-icon')).toBe('agent.reasoning')

    const xhigh = [...effortField.querySelectorAll<HTMLElement>('.t-radio-button')].find(
      el => el.textContent?.trim() === '超高',
    )!
    await act(async () => {
      xhigh.click()
      await Promise.resolve()
    })
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ effort: 'xhigh' }), 1, undefined)
  })

  it('renders collapsible permission rule cards without empty field clutter and preserves rule actions', async () => {
    const initial = {
      revision: 2,
      config: {
        defaults: { runtime: 'codex' as const },
        scopes: [],
        permissions: [
          {
            id: 'cross-provider-preview-20261127',
            adapterId: 'feishu',
            accountId: 'cli_a9f01',
            tenantId: 'tenant_prod_01',
            conversationId: 'oc_928371',
            userIds: ['ou_alice', 'ou_bob'],
            kinds: ['direct' as const],
            effect: 'allow' as const,
            fields: ['providerId' as const, 'model' as const],
            providerIds: ['fakemodel_aiden_dev', 'openai'],
            efforts: ['inherit' as const],
          },
          {
            id: 'deny-prod-group',
            adapterId: 'feishu',
            kinds: ['group' as const],
            effect: 'deny' as const,
          },
        ],
      },
      providers: [{ providerId: 'openai', title: 'OpenAI', models: [{ id: 'gpt-5.4' }] }],
      runtimes: [{
        id: 'codex',
        status: 'ok',
        providers: [{ providerId: 'openai', title: 'OpenAI', models: [{ id: 'gpt-5.4' }] }],
      }],
    }
    const draft = new ChannelSettingsDraft()
    await act(async () =>
      root.render(
        <ChannelTaskSettingsForm
          initial={initial}
          locale="zh-CN"
          draft={draft}
          signal={new AbortController().signal}
          read={async () => initial}
          save={async () => initial}
          onResult={() => {}}
        />,
      )
    )
    const cards = [...dom.window.document.querySelectorAll<HTMLElement>('[data-rule-card="permission"]')]
    expect(cards).toHaveLength(2)

    const first = cards[0]!
    expect(first.getAttribute('data-rule-effect')).toBe('allow')
    expect(first.getAttribute('data-expanded')).toBe('false')
    expect(first.textContent).toContain('允许')
    expect(first.textContent).toContain('cross-provider-preview-20261127')
    expect(first.textContent).toContain('飞书')
    expect(first.textContent).toContain('私聊')
    expect(first.textContent).toContain('可改: 服务商 · 模型')
    expect(first.textContent).toContain('服务商: fakemodel_aiden_dev, openai')
    expect(first.textContent).toContain('强度: 继承')
    // Must never render empty field clutter.
    expect(first.textContent).not.toContain('用户组:')
    expect(first.textContent).not.toContain('运行时范围:')
    expect(first.textContent).not.toContain('模型范围:')
    expect(first.querySelector('[data-rule-details="true"]')).toBeNull()

    // Second rule has all scope lists empty -> shows unrestricted badge and deny pill.
    const second = cards[1]!
    expect(second.getAttribute('data-rule-effect')).toBe('deny')
    expect(second.textContent).toContain('禁止')
    expect(second.textContent).toContain('全部维度不限')

    // Expanding reveals exact monospace identifiers and helper note.
    const toggle = first.querySelector<HTMLButtonElement>('.cxce-rule-toggle')!
    await act(async () => toggle.click())
    expect(first.getAttribute('data-expanded')).toBe('true')
    const details = first.querySelector('[data-rule-details="true"]')!
    expect(details).not.toBeNull()
    expect(details.textContent).toContain('cli_a9f01')
    expect(details.textContent).toContain('tenant_prod_01')
    expect(details.textContent).toContain('oc_928371')
    expect(details.textContent).toContain('ou_alice, ou_bob')
    expect(details.textContent).toContain('未限制的维度默认不限。')

    // Preserves edit / duplicate / delete actions on rule rows.
    const row = first.closest('.cxf-array-row')!
    expect(row.querySelector('.cxf-array-row-actions button[aria-label="编辑条目"]')).not.toBeNull()
    expect(row.querySelector('.cxf-array-row-actions button[aria-label="复制条目"]')).not.toBeNull()
    expect(row.querySelector('.cxf-array-row-actions button[aria-label="删除条目"]')).not.toBeNull()
  })

  it('renders a compact single-row empty-state card in RuntimeApprovalsPanel when no requests exist', async () => {
    const run = vi.fn(async () => ({ status: 'applied' as const, runtimeApprovals: [] }))
    await act(async () => {
      root.render(<RuntimeApprovalsPanel run={run} locale="zh-CN" />)
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    const emptyCard = dom.window.document.querySelector('[data-runtime-approvals-empty="true"]')
    expect(emptyCard).not.toBeNull()
    expect(emptyCard?.textContent).toContain('暂无审批请求。')
    expect(emptyCard?.querySelector('svg')).not.toBeNull()
  })

  it('unifies ManagerHeader back button with the standard header ghost icon button contract', async () => {
    const snapshot = managerSnapshot({ localization: { locale: 'zh-CN', direction: 'ltr', version: 1 } })
    const detailRouter = {
      ...managerRouter({ kind: 'plugin', pluginId: 'demo', tab: 'overview' }),
      capture: () => [{ kind: 'primary' as const, page: 'plugins' as const }, {
        kind: 'plugin' as const,
        pluginId: 'demo',
        tab: 'overview' as const,
      }],
      restore: () => {},
    }
    await act(async () =>
      root.render(
        <ManagerHeader
          router={detailRouter}
          snapshot={snapshot}
          model={managerModel(snapshot)}
          surface="modal"
          standaloneMode
          workspaceMode={false}
        />,
      )
    )
    const back = dom.window.document.querySelector<HTMLButtonElement>('button[aria-label="返回"]')
    expect(back).not.toBeNull()
    expect(back?.classList.contains('cxr-header-back')).toBe(true)
    expect(back?.classList.contains('cxr-ui-icon-action')).toBe(true)
    expect(back?.classList.contains('t-button')).toBe(false)

    // Top-level Settings destination `/manager/chat-execution` renders its section icon with no back button.
    const chatExecutionRouter = {
      ...managerRouter({ kind: 'chat-execution' }),
      capture: () => [{ kind: 'chat-execution' as const }],
      restore: () => {},
    }
    await act(async () =>
      root.render(
        <ManagerHeader
          router={chatExecutionRouter}
          snapshot={snapshot}
          model={managerModel(snapshot)}
          surface="modal"
          standaloneMode
          workspaceMode={false}
        />,
      )
    )
    expect(dom.window.document.querySelector('button[aria-label="返回"]')).toBeNull()

    const contentCss = readFileSync(
      new URL('../packages/cli/src/renderer/manager/manager-content.css', import.meta.url),
      'utf8',
    )
    expect(contentCss).toContain('.cxr-header-seat .cxr-header-back,')
    expect(contentCss).toContain('border-radius: 8px;')
    expect(contentCss).toContain('background: transparent;')
  })
})
