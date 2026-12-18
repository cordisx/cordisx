import React, { act, useState } from 'react'
import Schema from '@deepseek-ai/schemastery'
import { beforeEach, expect, it } from 'vitest'
import { dom, edit, input, root } from './helpers/host-react-form.js'
let SchemaForm: typeof import('../packages/cli/src/renderer/host-ui/SchemaForm.js').SchemaForm
let HostSchemaFormPage: typeof import('../packages/cli/src/renderer/host-ui/SchemaForm.js').HostSchemaFormPage
let schemaFormSnapshot: typeof import('../packages/cli/src/renderer/host-ui/SchemaForm.js').schemaFormSnapshot

// TDesign detects browser event support at import time; initialize the DOM first.
beforeEach(async () => {
  ;({ SchemaForm, HostSchemaFormPage, schemaFormSnapshot } = await import(
    '../packages/cli/src/renderer/host-ui/SchemaForm.js'
  ))
})

it('uses configuration field rows and validates bounds without losing invalid drafts', async () => {
  const schema = Schema.object({ size: Schema.number().min(9).max(19).required() })
  const invalid = schemaFormSnapshot(schema, { size: 30 }, 'en-US')
  expect(invalid.valid).toBe(false)
  expect(invalid.value.size).toBe(30)
  expect(schemaFormSnapshot(schema, { size: 15 }, 'en-US').valid).toBe(true)
  await act(async () =>
    root.render(<SchemaForm identity="board" schema={schema} value={{ size: 15 }} onChange={() => {}} />)
  )
  expect(dom.window.document.querySelector('.cxf-item')).not.toBeNull()
  expect(dom.window.document.querySelector('input')).not.toBeNull()
})

it('keeps ordinary SchemaForm fields in the standard framed layout', async () => {
  const schema = Schema.object({ entries: Schema.array(Schema.string()).default([]) })
  await act(async () =>
    root.render(<SchemaForm identity="ordinary" schema={schema} value={{ entries: [] }} onChange={() => {}} />)
  )
  const body = dom.window.document.querySelector('.cxf-form-grid')
  expect(body).not.toBeNull()
  expect(body?.querySelector('.cxf-label-row')?.textContent).toContain('Entries')
  expect(body?.querySelector('.cxf-item')?.hasAttribute('data-page-body')).toBe(false)
  expect(dom.window.document.querySelector('[data-schema-form-presentation]')).toBeNull()
})

it('revalidates against replaced choices and rejects asynchronous sources', () => {
  const schema = Schema.object({ mode: Schema.union(['score', 'token']).required() })
  expect(schemaFormSnapshot(schema, { mode: 'gone' }, 'en-US').valid).toBe(false)
  expect(
    schemaFormSnapshot(
      { type: 'object', '~standard': { version: 1, vendor: 'schemastery', validate: async () => ({ value: {} }) } },
      {},
      'en-US',
    ).valid,
  ).toBe(false)
})

it('reports external validation once per value change even with inline callbacks', async () => {
  const schema = Schema.object({ name: Schema.string().required() })
  const value = { name: 'room' }
  let reports = 0
  const render = () =>
    root.render(
      <SchemaForm
        identity="room"
        schema={schema}
        value={value}
        onChange={() => {}}
        onValidationChange={() => {
          reports++
        }}
      />,
    )
  await act(async () => render())
  await act(async () => render())
  expect(reports).toBe(1)
  await act(async () =>
    root.render(
      <SchemaForm
        identity="room"
        schema={schema}
        value={{ name: 'new' }}
        onChange={() => {}}
        onValidationChange={() => {
          reports++
        }}
      />,
    )
  )
  expect(reports).toBe(2)
})

it('emits a controlled draft through the shared boolean presenter', async () => {
  const schema = Schema.object({ enabled: Schema.boolean().default(false) })
  let received: unknown
  await act(async () =>
    root.render(
      <SchemaForm
        identity="switch"
        schema={schema}
        value={{ enabled: false }}
        onChange={snapshot => {
          received = snapshot
        }}
      />,
    )
  )
  const control = dom.window.document.querySelector<HTMLElement>('input[type="checkbox"]')!
  expect(control).not.toBeNull()
  await act(async () => control.click())
  expect(received).toMatchObject({ value: { enabled: true }, valid: true, issues: [] })
})

it('renders explicit semantic left-side field icons in nested subpage rows before the label text', async () => {
  const schema = Schema.object({
    models: Schema.array(Schema.object({
      id: Schema.string().required().extra('extra', { label: 'Exact ID', cordisxForm: { icon: 'host:key' } }),
      label: Schema.string().extra('extra', { label: 'Name', cordisxForm: { icon: 'host:tags' } }),
      plain: Schema.string().extra('extra', { label: 'Plain Field' }),
    })).default([]).extra('extra', { cordisxForm: { presenter: { version: 1, kind: 'array.object-page' } } }),
  })
  await act(async () =>
    root.render(<SchemaForm identity="nested-icons" schema={schema} value={{ models: [] }} onChange={() => {}} />)
  )
  await act(async () =>
    dom.window.document.querySelector<HTMLButtonElement>('.cxf-array-editor-toolbar button')!.click()
  )
  const page = dom.window.document.querySelector('.cxf-form-subpage')!
  expect(page).not.toBeNull()
  expect(page.querySelectorAll('.cxf-field-icon')).toHaveLength(2)
  const idLabel = page.querySelector('[data-config-path$=".id"] .cxf-field-label')!
  expect(idLabel.firstElementChild?.classList.contains('cxf-field-icon')).toBe(true)
  expect(page.querySelector('[data-config-path$=".id"] .cxf-field-label-text')?.textContent).toBe('Exact ID')
  expect(page.querySelector('[data-config-path$=".label"] .cxf-field-label-text')?.textContent).toBe('Name')
  expect(page.querySelector('[data-config-path$=".plain"] .cxf-field-icon')).toBeNull()
  expect(page.querySelector('[data-config-path$=".plain"] .cxf-field-label-text')?.textContent).toBe('Plain Field')
})

it('keeps validation live while showing field errors only after leaving the field', async () => {
  const schema = Schema.object({ name: Schema.string().required() })
  const reports: boolean[] = []
  function Draft() {
    const [value, setValue] = useState<Record<string, unknown>>({ name: '' })
    return (
      <SchemaForm
        identity="required-draft"
        schema={schema}
        value={value}
        onChange={snapshot => setValue(snapshot.value)}
        onValidationChange={snapshot => reports.push(snapshot.valid)}
      />
    )
  }
  const error = () => dom.window.document.querySelector('[data-config-path="name"] .cxf-error')!
  await act(async () => root.render(<Draft />))
  expect(reports).toEqual([false])
  expect(input('name').getAttribute('aria-invalid')).toBe('false')
  expect(error().textContent).toBe('')

  await edit('name', 'Room')
  expect(reports.at(-1)).toBe(true)
  await edit('name', '')
  expect(reports.at(-1)).toBe(false)
  expect(input('name').getAttribute('aria-invalid')).toBe('false')
  expect(error().textContent).toBe('')

  await act(async () => input('name').blur())
  expect(input('name').getAttribute('aria-invalid')).toBe('true')
  expect(error().textContent).toBe('Required')
  expect(reports).toEqual([false, true, false])

  await edit('name', 'Room')
  expect(reports.at(-1)).toBe(true)
  expect(input('name').getAttribute('aria-invalid')).toBe('false')
  expect(error().textContent).toBe('')
  await edit('name', '')
  expect(reports.at(-1)).toBe(false)
  expect(dom.window.document.activeElement).toBe(input('name'))
  expect(input('name').getAttribute('aria-invalid')).toBe('true')
  expect(error().textContent).toBe('Required')
})

it('resets field error visibility when the form identity changes', async () => {
  const schema = Schema.object({ name: Schema.string().required() })
  const value = { name: '' }
  const render = (identity: string) =>
    root.render(<SchemaForm identity={identity} schema={schema} value={value} onChange={() => {}} />)
  await act(async () => render('first-draft'))
  await act(async () => {
    input('name').focus()
    input('name').blur()
  })
  expect(input('name').getAttribute('aria-invalid')).toBe('true')

  await act(async () => render('second-draft'))
  expect(input('name').getAttribute('aria-invalid')).toBe('false')
  expect(dom.window.document.querySelector('[data-config-path="name"] .cxf-error')?.textContent).toBe('')
  await act(async () => {
    input('name').focus()
    input('name').blur()
  })
  expect(input('name').getAttribute('aria-invalid')).toBe('true')
})

it('waits for focus to leave the entire field before exposing a multi-control error', async () => {
  const schema = Schema.object({
    mode: Schema.union(['score', 'token']).required().extra('extra', {
      cordisxForm: { presenter: { version: 1, kind: 'choice.segmented' } },
    }),
    name: Schema.string(),
  })
  await act(async () =>
    root.render(<SchemaForm identity="segmented-draft" schema={schema} value={{}} onChange={() => {}} />)
  )
  const controls = dom.window.document.querySelectorAll<HTMLInputElement>('[data-config-path="mode"] input')
  expect(controls).toHaveLength(2)
  const error = () => dom.window.document.querySelector('[data-config-path="mode"] .cxf-error')!
  await act(async () => controls[0]!.focus())
  await act(async () => controls[1]!.focus())
  expect(dom.window.document.activeElement).toBe(controls[1])
  expect([...controls].map(control => control.getAttribute('aria-invalid'))).toEqual(['false', 'false'])
  expect(error().textContent).toBe('')

  await act(async () => input('name').focus())
  expect([...controls].map(control => control.getAttribute('aria-invalid'))).toEqual(['true', 'true'])
  expect(error().textContent).toBe('Required')
  expect(input('name').getAttribute('aria-invalid')).toBe('false')
})

it('keeps a new object-array item invalid without exposing untouched child errors or committing its draft', async () => {
  const schema = Schema.object({
    name: Schema.string(),
    models: Schema.array(Schema.object({ id: Schema.string().required() })).default([]).extra('extra', {
      cordisxForm: { presenter: { version: 1, kind: 'array.object-page' } },
    }),
  })
  const value = { name: 'parent draft', models: [] }
  const changes: unknown[] = []
  await act(async () =>
    root.render(
      <SchemaForm identity="new-model" schema={schema} value={value} onChange={snapshot => changes.push(snapshot)} />,
    )
  )
  await act(async () =>
    dom.window.document.querySelector<HTMLButtonElement>('[data-config-path="models"] [data-array-action="add"]')!
      .click()
  )
  const page = dom.window.document.querySelector('.cxf-form-page-layer:not([hidden])')!
  const child = page.querySelector<HTMLInputElement>('[data-config-path$=".id"] input')!
  const error = page.querySelector('[data-config-path$=".id"] .cxf-error')!
  const confirm = page.querySelector<HTMLButtonElement>('.cxf-form-action-buttons button:last-child')!
  expect(child).not.toBeNull()
  expect(child.getAttribute('aria-invalid')).toBe('false')
  expect(error.textContent).toBe('')
  expect(confirm.disabled).toBe(true)
  expect(changes).toEqual([])

  await act(async () => {
    child.focus()
    child.blur()
  })
  expect(child.getAttribute('aria-invalid')).toBe('true')
  expect(error.textContent).toBe('Required')
  expect(confirm.disabled).toBe(true)
  await act(async () => confirm.click())
  expect(changes).toEqual([])
  expect(value).toEqual({ name: 'parent draft', models: [] })

  await act(async () => page.querySelector<HTMLButtonElement>('.cxf-form-action-buttons button:first-child')!.click())
  expect(dom.window.document.querySelector('.cxf-form-page-layer')).toBeNull()
  expect(input('name').value).toBe('parent draft')
  expect(changes).toEqual([])
})

it('renders declarative fields with groups, switches, selects, masked secrets, readOnly copyable inputs, and action footer', async () => {
  expect(SchemaForm.supportsDeclarativeFields).toBe(true)
  const submitted: unknown[] = []
  function DeclarativeHost() {
    const [value, setValue] = useState<Record<string, unknown>>({
      enabled: false,
      mode: 'workspace',
      port: 19646,
      secret: 's3cr3t',
      callbackUrl: 'https://example.test/callback',
    })
    return (
      <SchemaForm
        identity="declarative-settings"
        locale="zh-CN"
        fields={[
          {
            key: 'enabled',
            type: 'boolean',
            label: '启用服务',
            icon: 'host:settings',
            group: { id: 'general', title: '基础设置', description: '通用开关与端口。' },
          },
          {
            key: 'mode',
            type: 'select',
            label: '分组方式',
            options: [
              { value: 'workspace', label: '按工作区' },
              { value: 'flat', label: '平铺列表' },
            ],
            group: { id: 'general', title: '基础设置', description: '通用开关与端口。' },
          },
          {
            key: 'port',
            type: 'integer',
            label: '端口',
            min: 1,
            max: 65535,
            disabled: true,
            group: { id: 'general', title: '基础设置', description: '通用开关与端口。' },
          },
          {
            key: 'secret',
            type: 'string',
            label: '密钥',
            secret: true,
            placeholder: '输入密钥',
            group: { id: 'auth', title: '凭证配置' },
          },
          {
            key: 'callbackUrl',
            type: 'string',
            label: '回调地址',
            readOnly: true,
            copyable: true,
            group: { id: 'auth', title: '凭证配置' },
          },
        ]}
        value={value}
        confirmActions
        onChange={next => setValue(next.value as Record<string, unknown>)}
        onSubmit={next => {
          submitted.push(next.value)
        }}
      />
    )
  }

  await act(async () => root.render(<DeclarativeHost />))
  expect(dom.window.document.querySelectorAll('.cxf-section')).toHaveLength(2)
  expect(dom.window.document.querySelector('[data-config-path="enabled"] .t-switch')).not.toBeNull()
  expect(dom.window.document.querySelector<HTMLInputElement>('[data-config-path="secret"] input')?.type).toBe(
    'password',
  )
  expect(dom.window.document.querySelector<HTMLInputElement>('[data-config-path="callbackUrl"] input')?.readOnly).toBe(
    true,
  )
  const copyBtn = dom.window.document.querySelector<HTMLButtonElement>(
    '[data-config-path="callbackUrl"] .cxf-copyable-input-btn',
  )
  expect(copyBtn).not.toBeNull()
  expect(copyBtn?.textContent?.trim()).toBe('')
  expect(copyBtn?.getAttribute('aria-label')).toBe('复制')
  expect(copyBtn?.getAttribute('title')).toBe('复制')
  expect(dom.window.document.querySelectorAll('.cxf-field-icon')).toHaveLength(1)
  expect(
    dom.window.document.querySelector('[data-config-path="enabled"] .cxf-field-label')?.firstElementChild
      ?.classList.contains('cxf-field-icon'),
  ).toBe(true)
  expect(dom.window.document.querySelector('[data-config-path="port"] .cxf-field-icon')).toBeNull()
  expect(dom.window.document.querySelectorAll('[data-host-form-action="field-actions"]')).toHaveLength(0)
  expect(dom.window.document.querySelector<HTMLInputElement>('[data-config-path="port"] input')?.disabled).toBe(true)

  const submitBtn = dom.window.document.querySelector<HTMLButtonElement>('[data-schema-form-submit="true"]')!
  const resetBtn = dom.window.document.querySelector<HTMLButtonElement>('[data-schema-form-reset="true"]')!
  expect(submitBtn.disabled).toBe(true)
  expect(resetBtn.disabled).toBe(true)

  await act(async () => {
    dom.window.document.querySelector<HTMLElement>('[data-config-path="enabled"] .t-switch')!.click()
  })
  expect(submitBtn.disabled).toBe(false)
  expect(resetBtn.disabled).toBe(false)

  await act(async () => submitBtn.click())
  expect(submitted).toEqual([
    {
      enabled: true,
      mode: 'workspace',
      port: 19646,
      secret: 's3cr3t',
      callbackUrl: 'https://example.test/callback',
    },
  ])

  await act(async () => resetBtn.click())
  expect(submitBtn.disabled).toBe(true)
})

it('supports visibleWhen conditional disclosure, hidden-field validation skip, and group status badges', async () => {
  const submitted: unknown[] = []
  function ConditionalForm() {
    const [value, setValue] = useState<Record<string, unknown>>({
      enabled: false,
      reuseApp: true,
      appId: '',
    })
    const group = {
      id: 'feishu',
      title: '飞书',
      badge: { label: '已就绪', tone: 'success' as const },
      description: '已检测到飞书应用。',
    }
    return (
      <SchemaForm
        identity="conditional-form"
        locale="zh-CN"
        fields={[
          { key: 'enabled', type: 'boolean', label: '启用飞书', defaultValue: false, group },
          {
            key: 'reuseApp',
            type: 'boolean',
            label: '复用渠道应用',
            defaultValue: true,
            visibleWhen: { field: 'enabled', equals: true },
            group,
          },
          {
            key: 'appId',
            type: 'string',
            label: '自定义 App ID',
            required: true,
            visibleWhen: values => values.enabled === true && values.reuseApp === false,
            group,
          },
        ]}
        value={value}
        autoSaveDebounceMs={30}
        onChange={next => setValue(next.value as Record<string, unknown>)}
        onSubmit={next => {
          submitted.push(next.value)
        }}
      />
    )
  }

  await act(async () => root.render(<ConditionalForm />))
  const badge = dom.window.document.querySelector('.cxf-section-badge')
  expect(badge?.textContent).toBe('已就绪')
  expect(badge?.getAttribute('data-tone')).toBe('success')

  // Default mode uses real-time auto-save with zero Save/Reset footer buttons
  expect(dom.window.document.querySelector('[data-schema-form-submit="true"]')).toBeNull()
  expect(dom.window.document.querySelector('[data-schema-form-reset="true"]')).toBeNull()

  // Disabled state: sub-fields collapsed, required hidden appId does not block save
  expect(dom.window.document.querySelector('[data-config-path="reuseApp"]')).toBeNull()
  expect(dom.window.document.querySelector('[data-config-path="appId"]')).toBeNull()

  // Turn enabled ON: reuseApp appears AND discrete switch auto-saves immediately
  await act(async () => {
    dom.window.document.querySelector<HTMLElement>('[data-config-path="enabled"] .t-switch')!.click()
    await Promise.resolve()
  })
  expect(dom.window.document.querySelector('[data-config-path="reuseApp"]')).not.toBeNull()
  expect(dom.window.document.querySelector('[data-config-path="appId"]')).toBeNull()
  expect(submitted).toEqual([{ enabled: true, reuseApp: true, appId: '' }])

  // Turn reuseApp OFF: required appId appears -> invalid draft is NOT persisted
  await act(async () => {
    dom.window.document.querySelector<HTMLElement>('[data-config-path="reuseApp"] .t-switch')!.click()
    await Promise.resolve()
  })
  expect(dom.window.document.querySelector('[data-config-path="appId"]')).not.toBeNull()
  expect(submitted).toHaveLength(1)

  // Fill required appId and flush immediately on blur -> auto-saves cleanly
  await edit('appId', 'cli_custom_123')
  expect(submitted).toHaveLength(1)
  await act(async () => {
    const appIdInput = dom.window.document.querySelector<HTMLInputElement>('[data-config-path="appId"] input')!
    appIdInput.dispatchEvent(new dom.window.FocusEvent('focusout', { bubbles: true }))
    await Promise.resolve()
  })
  expect(submitted).toEqual([
    { enabled: true, reuseApp: true, appId: '' },
    { enabled: true, reuseApp: false, appId: 'cli_custom_123' },
  ])
})

it('renders leading icons in segmented radio options and restores left-side field-actions trigger on schema fields', async () => {
  const schema = Schema.object({
    deploymentMode: Schema.string().default('local').extra('extra', {
      label: 'Deployment Mode',
      cordisxForm: { icon: 'host:key' },
    }),
  })
  await act(async () =>
    root.render(
      <>
        <SchemaForm
          identity="menu-left-icon"
          schema={schema}
          value={{ deploymentMode: 'local' }}
          onChange={() => {}}
        />
        <SchemaForm
          identity="segmented-icons"
          locale="zh-CN"
          fields={[
            {
              key: 'scope',
              type: 'radio',
              label: '配置范围',
              icon: 'host:settings',
              options: [
                { value: 'personal', label: '个人偏好', icon: 'host:user' },
                { value: 'platform', label: '平台默认', icon: 'host:globe' },
              ],
            },
          ]}
          value={{ scope: 'personal' }}
          onChange={() => {}}
        />
      </>,
    )
  )

  const menuLabel = dom.window.document.querySelector('[data-config-path="deploymentMode"] .cxf-field-label')!
  const trigger = menuLabel.querySelector<HTMLButtonElement>('[data-host-form-action="field-actions"]')!
  expect(trigger).not.toBeNull()
  expect(trigger.getAttribute('data-host-form-action-icon')).toBe('host:key')
  expect(menuLabel.firstElementChild).toBe(trigger)
  expect(trigger.querySelector('[data-host-icon-key="more"]')).toBeNull()

  const scopeField = dom.window.document.querySelector('[data-config-path="scope"]')!
  expect(scopeField.querySelector('.cxf-field-label')?.firstElementChild?.classList.contains('cxf-field-icon')).toBe(
    true,
  )
  const optionLabels = [...scopeField.querySelectorAll('.cxf-segmented-option-label')]
  expect(optionLabels).toHaveLength(2)
  expect(optionLabels[0]?.querySelector('[data-host-icon="host:user"]')).not.toBeNull()
  expect(optionLabels[1]?.querySelector('[data-host-icon="host:globe"]')).not.toBeNull()
})

it('supports group header actions, group lead, field badges/actions/trailers, custom controls, and LayeredScopeSwitch', async () => {
  const { LayeredScopeSwitch } = await import('../packages/cli/src/renderer/host-ui/LayeredScopeSwitch.js')
  const submitted: unknown[] = []
  const scopes: string[] = []
  function LayeredHost() {
    const [scope, setScope] = useState<'user' | 'platform'>('user')
    const [value, setValue] = useState<Record<string, unknown>>({
      appName: 'CordisX',
      appIcon: { kind: 'custom', name: 'logo.png' },
      lockedTheme: 'dark',
    })
    return (
      <>
        <LayeredScopeSwitch
          value="user"
          canManagePlatform={false}
          onChange={() => {}}
        />
        <SchemaForm
          identity="layered-branding"
          locale="zh-CN"
          fields={[
            {
              key: 'appName',
              type: 'string',
              label: '应用名称',
              icon: 'host:palette',
              group: { id: 'branding', title: '品牌与图标', description: '自定义 Web 应用展示。' },
            },
            {
              key: 'appIcon',
              type: 'custom',
              label: '应用图标',
              icon: 'host:files',
              group: { id: 'branding', title: '品牌与图标', description: '自定义 Web 应用展示。' },
            },
            {
              key: 'lockedTheme',
              type: 'string',
              label: '主题模式',
              group: { id: 'minimal' },
            },
          ]}
          value={value}
          renderGroupHeaderActions={{
            branding: (
              <LayeredScopeSwitch
                value={scope}
                locale="zh-CN"
                dataAttrPrefix="branding"
                onChange={next => {
                  scopes.push(next)
                  setScope(next)
                }}
              />
            ),
            minimal: <button type="button" data-minimal-action="true">恢复默认</button>,
          }}
          renderGroupLead={{
            branding: <div data-live-preview="true">Live Preview: {String(value.appName)}</div>,
          }}
          fieldBadges={{
            appName: [{ label: '个人覆盖', tone: 'accent' }],
            lockedTheme: [{ label: '平台已锁定', tone: 'warning' }],
          }}
          fieldLabelActions={{
            appName: <button type="button" data-reset-field="appName">重置</button>,
          }}
          fieldControlTrailers={{
            appName: <span data-lock-trailer="appName">锁定</span>,
          }}
          renderFieldControls={{
            appIcon: ctx => (
              <button
                type="button"
                data-custom-upload="true"
                disabled={ctx.disabled}
                onClick={() => ctx.onChange({ kind: 'custom', name: 'next.png' })}
              >
                上传图标
              </button>
            ),
          }}
          onChange={next => setValue(next.value as Record<string, unknown>)}
          onSubmit={next => {
            submitted.push(next.value)
          }}
        />
      </>
    )
  }

  await act(async () => root.render(<LayeredHost />))

  // canManagePlatform=false renders null -> only 1 LayeredScopeSwitch mounted
  expect(dom.window.document.querySelectorAll('[data-layered-scope-switch="true"]')).toHaveLength(1)
  const scopeSwitch = dom.window.document.querySelector('[data-branding-scope-switch="true"]')!
  expect(scopeSwitch).not.toBeNull()
  const userBtn = scopeSwitch.querySelector<HTMLElement>('[data-branding-scope="user"]')!
  const platformBtn = scopeSwitch.querySelector<HTMLElement>('[data-branding-scope="platform"]')!
  expect(userBtn.textContent?.trim()).toBe('个人偏好')
  expect(platformBtn.textContent?.trim()).toBe('平台默认')
  expect(userBtn.querySelector('svg')?.getAttribute('data-host-icon-fallback')).toBe('none')
  expect(platformBtn.querySelector('svg')?.getAttribute('data-host-icon-fallback')).toBe('none')

  await act(async () => {
    platformBtn.click()
  })
  expect(scopes).toEqual(['platform'])

  // Group header actions render even when title/description are omitted
  const minimalGroup = dom.window.document.querySelector('[data-schema-form-group="minimal"]')!
  expect(minimalGroup.querySelector('.cxf-section-heading[data-has-actions="true"]')).not.toBeNull()
  expect(minimalGroup.querySelector('[data-minimal-action="true"]')).not.toBeNull()

  // Group lead renders inside .cxf-form-grid above rows
  const brandingGrid = dom.window.document.querySelector('[data-schema-form-group="branding"] .cxf-form-grid')!
  expect(brandingGrid.firstElementChild?.getAttribute('data-schema-form-group-lead')).toBe('branding')
  expect(brandingGrid.querySelector('[data-live-preview="true"]')?.textContent).toBe('Live Preview: CordisX')

  // Field badges, inline label action, and control trailer
  const appNameRow = dom.window.document.querySelector('[data-config-path="appName"]')!
  expect(appNameRow.querySelector('.cxf-field-badge[data-tone="accent"]')?.textContent).toBe('个人覆盖')
  expect(appNameRow.querySelector('.cxf-field-label-action [data-reset-field="appName"]')).not.toBeNull()
  expect(appNameRow.querySelector('.cxf-control-seat[data-has-trailer="true"]')).not.toBeNull()
  expect(appNameRow.querySelector('.cxf-control-trailer [data-lock-trailer="appName"]')).not.toBeNull()

  const lockedRow = dom.window.document.querySelector('[data-config-path="lockedTheme"]')!
  expect(lockedRow.querySelector('.cxf-field-badge[data-tone="warning"]')?.textContent).toBe('平台已锁定')

  // Custom control renders inside unified .cxf-item and triggers discrete auto-save cleanly
  const uploadBtn = dom.window.document.querySelector<HTMLButtonElement>(
    '[data-config-path="appIcon"] [data-custom-upload="true"]',
  )!
  expect(uploadBtn).not.toBeNull()
  await act(async () => {
    uploadBtn.click()
    await Promise.resolve()
  })
  expect(submitted).toEqual([
    {
      appName: 'CordisX',
      appIcon: { kind: 'custom', name: 'next.png' },
      lockedTheme: 'dark',
    },
  ])
})

it('supports HostSchemaFormPage externalStyles, custom controlIds, immediate fieldErrors, and transientSecretPaths', async () => {
  await act(async () =>
    root.render(
      <HostSchemaFormPage
        externalStyles
        footer={<div className="cxf-form-actions" />}
        form={{
          identity: 'host-channel-extras',
          fields: [
            { key: 'tenantId', type: 'string', label: 'Tenant ID' },
            { key: 'secret', type: 'string', label: 'App Secret', secret: true },
          ],
          value: { tenantId: 'wrong', secret: '' },
          locale: 'en',
          controlIds: {
            tenantId: 'custom-tenant-control',
            secret: 'custom-secret-control',
          },
          fieldErrors: {
            tenantId: 'Tenant mismatch error',
          },
          transientSecretPaths: ['secret'],
          onChange: () => {},
        }}
      />,
    )
  )
  expect(dom.window.document.querySelector('[data-schema-form="host-channel-extras"] style')).toBeNull()
  expect(dom.window.document.querySelector('#custom-tenant-control input')).not.toBeNull()
  const tenantError = dom.window.document.querySelector<HTMLElement>('#custom-tenant-control-error')!
  expect(tenantError.hidden).toBe(false)
  expect(tenantError.textContent).toBe('Tenant mismatch error')
  expect(
    dom.window.document.querySelector('#custom-secret-control')?.getAttribute('data-channel-credential-capture'),
  ).toBe('true')
})
