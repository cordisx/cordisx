import React, { act } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { dom, root } from './helpers/host-react-form.js'
import { ChannelSettingsDraft } from '../packages/cli/src/renderer/channel-settings-draft.js'
import { registerManagedConsoleSeat } from '../packages/cli/src/renderer/managed-console-seats.js'

let ChannelTaskSettingsForm:
  typeof import('../packages/cli/src/renderer/channel-task-settings-form.js').ChannelTaskSettingsForm
let ChannelTaskSettingsWorkflow:
  typeof import('../packages/cli/src/renderer/channel-task-settings-workflow.js').ChannelTaskSettingsWorkflow
beforeEach(async () => {
  ;({ ChannelTaskSettingsForm } = await import('../packages/cli/src/renderer/channel-task-settings-form.js'))
  ;({ ChannelTaskSettingsWorkflow } = await import('../packages/cli/src/renderer/channel-task-settings-workflow.js'))
})
const providers = [{
  providerId: 'one',
  title: 'Provider one',
  models: [{ id: 'model-one', reasoningCapabilities: { efforts: ['low', 'high'] } }],
}, {
  providerId: 'two',
  title: 'Provider two',
  models: [{ id: 'model-two', reasoningCapabilities: { efforts: ['low'] } }],
}]

describe('Host Channel model settings forms', () => {
  it('allows selecting an explicit Channel runtime when the global default is invalid', async () => {
    const initial = {
      revision: 0,
      globalRuntimeUnavailable: true,
      config: { defaults: {}, scopes: [], permissions: [] },
      providers,
      runtimes: [{ id: 'codex', providers }],
    }
    const draft = new ChannelSettingsDraft()
    await act(async () =>
      root.render(
        <ChannelTaskSettingsForm
          initial={initial}
          locale="zh-CN"
          signal={new AbortController().signal}
          draft={draft}
          read={async () => initial}
          save={async (config, rev) => ({ ...initial, config: config as typeof initial.config, revision: rev + 1 })}
          onResult={() => {}}
        />,
      )
    )
    expect(dom.window.document.body.textContent).toContain('全局默认运行时无效')
    const runtime = dom.window.document.querySelector<HTMLElement>('[data-config-path="defaults.runtime"] input')!
    await act(async () => {
      runtime.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true }))
      runtime.click()
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    const option = [...dom.window.document.querySelectorAll<HTMLElement>('.t-select-option')]
      .find(item => item.textContent?.trim() === 'Codex')!
    await act(async () => {
      option.click()
      await Promise.resolve()
    })
    expect(draft.snapshot().value.defaults).toMatchObject({ runtime: 'codex' })
  })

  it('uses the global runtime catalog while the creation default inherits it', async () => {
    const dshProviders = [{
      providerId: 'dsh-provider',
      title: 'DSH provider',
      models: [{ id: 'dsh-model', label: 'DSH model' }],
    }]
    const initial = {
      revision: 0,
      globalRuntime: 'dsh',
      config: { defaults: {}, scopes: [], permissions: [] },
      providers,
      runtimes: [{ id: 'codex', providers }, { id: 'dsh', providers: dshProviders }],
    }
    const draft = new ChannelSettingsDraft()
    await act(async () =>
      root.render(
        <ChannelTaskSettingsForm
          initial={initial}
          locale="zh-CN"
          signal={new AbortController().signal}
          draft={draft}
          read={async () => initial}
          save={async (config, rev) => ({ ...initial, config: config as typeof initial.config, revision: rev + 1 })}
          onResult={() => {}}
        />,
      )
    )
    const target = dom.window.document.querySelector<HTMLElement>('[data-config-path="defaults.providerId"] input')!
    await act(async () => {
      target.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true }))
      target.click()
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    const options = [...dom.window.document.querySelectorAll<HTMLElement>('.t-select-option')]
    expect(options.map(option => option.textContent?.trim())).toContain('DSH provider')
    expect(options.map(option => option.textContent?.trim())).not.toContain('Provider one')
    await act(async () => {
      options.find(option => option.textContent?.trim() === 'DSH provider')!.click()
      await Promise.resolve()
    })
    expect(draft.snapshot().value.defaults).toMatchObject({ providerId: 'dsh-provider' })
    expect((draft.snapshot().value.defaults as Record<string, unknown>).runtime || undefined).toBeUndefined()
  })

  it('switches creation defaults to a runtime-specific provider and model', async () => {
    const dshProviders = [{
      providerId: 'dsh-provider',
      title: 'DSH provider',
      models: [{ id: 'dsh-model', label: 'DSH model' }],
    }]
    const initial = {
      revision: 0,
      config: {
        defaults: { runtime: 'codex' as const, providerId: 'one', model: 'model-one' },
        scopes: [],
        permissions: [],
      },
      providers,
      runtimes: [
        { id: 'codex', status: 'ok', providers },
        { id: 'dsh', status: 'ok', providers: dshProviders },
      ],
    }
    const draft = new ChannelSettingsDraft()
    const save = vi.fn(async (config, revision) => ({ ...initial, config, revision: revision + 1 }))
    await act(async () =>
      root.render(
        <ChannelTaskSettingsForm
          initial={initial}
          locale="zh-CN"
          signal={new AbortController().signal}
          draft={draft}
          read={async () => initial}
          save={save}
          onResult={() => {}}
        />,
      )
    )
    const choose = async (field: string, label: string) => {
      const path = field === 'externalRuntimePermissions' ? field : `defaults.${field}`
      const target = dom.window.document.querySelector<HTMLElement>(`[data-config-path="${path}"] input`)!
      expect(target).toBeDefined()
      await act(async () => {
        target.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true }))
        target.click()
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      const option = [...dom.window.document.querySelectorAll<HTMLElement>('.t-select-option')]
        .find(item => item.textContent?.trim() === label)
      expect(option, label).toBeDefined()
      await act(async () => {
        option!.click()
        await new Promise(resolve => setTimeout(resolve, 0))
      })
    }
    expect(dom.window.document.body.textContent).toContain('同一系统账号的进程可能访问数据并修改此设置')
    await choose('externalRuntimePermissions', '使用运行时自身权限')
    await choose('runtime', 'DeepSeek Harness')
    expect(draft.snapshot().value.defaults).toMatchObject({ runtime: 'dsh' })
    expect((draft.snapshot().value.defaults as Record<string, unknown>).providerId ?? '').toBe('')
    expect((draft.snapshot().value.defaults as Record<string, unknown>).model ?? '').toBe('')
    await choose('providerId', 'DSH provider')
    await choose('model', 'DSH model')
    expect(save).toHaveBeenCalled()
    expect(save.mock.calls.at(-1)![0]).toMatchObject({
      externalRuntimePermissions: 'runtime-managed',
      defaults: { runtime: 'dsh', providerId: 'dsh-provider', model: 'dsh-model' },
    })
  })

  it('shows unavailable project authority as a disabled control', async () => {
    const initial = {
      revision: 0,
      settings: { providerId: 'one', model: 'model-one' },
      providers,
      projects: [],
      projectAvailability: 'unavailable' as const,
    }
    await act(async () =>
      root.render(
        <ChannelTaskSettingsForm
          initial={initial}
          locale="zh-CN"
          signal={new AbortController().signal}
          read={async () => initial}
          save={async () => initial}
          onResult={() => {}}
        />,
      )
    )
    const project = dom.window.document.querySelector('[data-config-path="projectId"]')!
    expect(project.textContent).toContain('不可用')
    expect(project.querySelector('input')?.disabled).toBe(true)
  })
  it('saves Fast false and a real project from the same filled-radio/schema form', async () => {
    const initial = {
      revision: 0,
      settings: { providerId: 'one', model: 'model-one', fast: true, projectId: 'repo-a' },
      projects: [{ projectId: 'repo-a', name: 'Repository A' }, { projectId: 'repo-b', name: 'Repository B' }],
      providers,
    }
    const draft = new ChannelSettingsDraft()
    const save = vi.fn(async (settings, revision) => ({ ...initial, settings, revision: revision + 1 }))
    await act(async () =>
      root.render(
        <ChannelTaskSettingsForm
          initial={initial}
          locale="zh-CN"
          signal={new AbortController().signal}
          draft={draft}
          read={async () => initial}
          save={save}
          onResult={() => {}}
        />,
      )
    )
    const fast = dom.window.document.querySelector('[data-config-path="fast"] .t-radio-group')!
    expect(fast.className).toContain('filled')
    const off = [...fast.querySelectorAll<HTMLElement>('.t-radio-button')].find(item =>
      item.textContent?.trim() === '关闭'
    )!
    await act(async () => {
      off.click()
      await Promise.resolve()
    })
    expect(draft.snapshot().value.fast).toBe(false)
    expect(save).toHaveBeenLastCalledWith({
      providerId: 'one',
      model: 'model-one',
      fast: false,
      projectId: 'repo-a',
    }, 0)
    expect(dom.window.document.querySelector('[data-config-path="projectId"] .t-select')).not.toBeNull()
    await act(async () => draft.change({ ...draft.snapshot().value, projectId: 'repo-b' }))
    await act(async () =>
      dom.window.document.querySelector('form')!.dispatchEvent(
        new dom.window.Event('submit', { bubbles: true, cancelable: true }),
      )
    )
    expect(save).toHaveBeenLastCalledWith({
      providerId: 'one',
      model: 'model-one',
      fast: false,
      projectId: 'repo-b',
    }, 1)
  })
  it('presents admitted choices and saves a changed effort through the real filled radio control', async () => {
    const initial = { revision: 4, settings: { providerId: 'one', model: 'model-one', effort: 'low' }, providers }
    const save = vi.fn(async (settings, revision) => ({ ...initial, settings, revision: revision + 1 }))
    const onResult = vi.fn(), draft = new ChannelSettingsDraft()
    await act(async () =>
      root.render(
        <ChannelTaskSettingsForm
          initial={initial}
          locale="zh-CN"
          signal={new AbortController().signal}
          draft={draft}
          read={async () => initial}
          save={save}
          onResult={onResult}
        />,
      )
    )
    expect(dom.window.document.querySelector('[data-config-path="providerId"] .t-select')).not.toBeNull()
    expect(dom.window.document.querySelector('[data-config-path="model"] .t-select')).not.toBeNull()
    const group = dom.window.document.querySelector('[data-config-path="effort"] .t-radio-group')!
    expect(group.className).toContain('filled')
    const high = [...group.querySelectorAll<HTMLElement>('.t-radio-button')].find(item =>
      item.textContent?.trim() === '高'
    )!
    expect(high).toBeDefined()
    await act(async () => high.click())
    await act(async () =>
      dom.window.document.querySelector('form')!.dispatchEvent(
        new dom.window.Event('submit', { bubbles: true, cancelable: true }),
      )
    )
    expect(save).toHaveBeenCalledExactlyOnceWith({ providerId: 'one', model: 'model-one', effort: 'high' }, 4)
    expect(draft.snapshot()).toMatchObject({ revision: 5, conflict: false, baseline: { effort: 'high' } })
    expect(onResult).toHaveBeenLastCalledWith({ status: 'applied', code: 'SAVED' })
  })

  it('saves through the production workflow with CAS and retains a conflicting draft without replaying it', async () => {
    const target = dom.window.document.createElement('div'),
      lifetime = new AbortController(),
      draft = new ChannelSettingsDraft()
    dom.window.document.body.append(target)
    registerManagedConsoleSeat(target, 'channel', lifetime.signal)
    let revision = 7, settings = { providerId: 'one', model: 'model-one', effort: 'low' }
    const run = vi.fn(async (operation: string, input: Record<string, unknown>) => {
      if (operation === 'model-list') return { status: 'applied', task: { providers } }
      if (operation === 'task-settings-set') {
        if (input.expectedRevision !== revision) return { status: 'rejected', code: 'REVISION_CONFLICT' }
        settings = input.settings as typeof settings
        revision += 1
      }
      return { status: 'applied', task: { revision, settings, application: 'saved' } }
    })
    const authorize = vi.fn(async () => true), onResult = vi.fn()
    const workflow = new ChannelTaskSettingsWorkflow({
      document: dom.window.document,
      lifetime: lifetime.signal,
      live: () => true,
      run: run as never,
    })
    let handle: Awaited<ReturnType<typeof workflow.mount>> | undefined
    const submit = () =>
      target.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }))
    try {
      await act(async () => {
        handle = await workflow.mount({
          target,
          owner: 'channel',
          sessionId: 'chat',
          options: { signal: lifetime.signal, onResult },
          draft,
          live: () => true,
          authorize,
        })
      })
      expect(handle?.status).toBe('mounted')
      await act(async () => draft.change({ ...draft.snapshot().value, effort: 'high' }))
      await act(async () => {
        submit()
      })
      expect(run).toHaveBeenCalledWith('task-settings-set', {
        sessionId: 'chat',
        expectedRevision: 7,
        settings: { providerId: 'one', model: 'model-one', effort: 'high' },
      })
      expect(draft.snapshot()).toMatchObject({ revision: 8, baseline: { effort: 'high' } })
      revision = 9
      await act(async () => draft.change({ ...draft.snapshot().value, effort: 'low' }))
      await act(async () => {
        submit()
      })
      expect(onResult).toHaveBeenLastCalledWith({ status: 'conflict', code: 'REVISION_CONFLICT' })
      expect(draft.snapshot()).toMatchObject({ revision: 8, conflict: true, value: { effort: 'low' } })
      await act(async () => {
        submit()
      })
      expect(run.mock.calls.filter(([operation]) => operation === 'task-settings-set')).toHaveLength(2)
      expect(authorize).toHaveBeenCalledTimes(2)
      expect(target.querySelector('.cxce-conflict-bar')).not.toBeNull()
      expect(target.querySelector('.cxf-form-actions')).toBeNull()
    } finally {
      await act(async () => lifetime.abort())
      if (handle?.status === 'mounted') await handle.closed
      target.remove()
    }
  })
})
