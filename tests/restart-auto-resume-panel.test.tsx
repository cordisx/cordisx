import React, { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dom, root } from './helpers/host-react-form.js'

let RestartAutoResumePanel:
  typeof import('../packages/cli/src/renderer/manager/pages/RestartAutoResumePanel.js').RestartAutoResumePanel
let RESTART_AUTO_RESUME_LAYERS_URL: string
let RESTART_AUTO_RESUME_PLATFORM_URL: string

interface MockPayload {
  effective: {
    restartAutoResumeEnabled: boolean
    restartAutoResumeTtlMinutes: number
    restartAutoResumeMaxAttempts: number
  }
  provenance?: Record<string, string>
  locked?: Record<string, boolean>
  lockedKeys?: string[]
  layers?: Record<string, Record<string, unknown>>
  canManagePlatform: boolean
}

function makePayload(overrides: Partial<MockPayload> = {}): MockPayload {
  const effective = {
    restartAutoResumeEnabled: false,
    restartAutoResumeTtlMinutes: 15,
    restartAutoResumeMaxAttempts: 2,
    ...overrides.effective,
  }
  return {
    effective,
    provenance: overrides.provenance ?? {},
    locked: overrides.locked ?? {},
    lockedKeys: overrides.lockedKeys ?? [],
    layers: overrides.layers ?? { default: effective, platform: {}, team: {}, user: {} },
    canManagePlatform: overrides.canManagePlatform ?? true,
  }
}

function installFetch(handler: typeof fetch) {
  const savedGlobal = Object.getOwnPropertyDescriptor(globalThis, 'fetch')
  const savedWindow = Object.getOwnPropertyDescriptor(dom.window, 'fetch')
  Object.defineProperty(globalThis, 'fetch', { configurable: true, writable: true, value: handler })
  Object.defineProperty(dom.window, 'fetch', { configurable: true, writable: true, value: handler })
  return () => {
    if (savedGlobal) Object.defineProperty(globalThis, 'fetch', savedGlobal)
    else Reflect.deleteProperty(globalThis, 'fetch')
    if (savedWindow) Object.defineProperty(dom.window, 'fetch', savedWindow)
    else Reflect.deleteProperty(dom.window, 'fetch')
  }
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await new Promise(resolve => setTimeout(resolve, 0))
  })
}

function getFieldRow(key: string): HTMLElement | null {
  return dom.window.document.querySelector<HTMLElement>(`[data-config-path="${key}"]`)
}

function getSwitchButton(key: string): HTMLElement | null {
  const row = getFieldRow(key)
  if (!row) return null
  return row.querySelector<HTMLElement>('.t-switch')
}

describe('RestartAutoResumePanel', () => {
  let restoreFetch: (() => void) | undefined

  beforeEach(async () => {
    restoreFetch = undefined
    const mod = await import('../packages/cli/src/renderer/manager/pages/RestartAutoResumePanel.js')
    RestartAutoResumePanel = mod.RestartAutoResumePanel
    RESTART_AUTO_RESUME_LAYERS_URL = mod.RESTART_AUTO_RESUME_LAYERS_URL
    RESTART_AUTO_RESUME_PLATFORM_URL = mod.RESTART_AUTO_RESUME_PLATFORM_URL
  })

  afterEach(() => {
    restoreFetch?.()
    vi.useRealTimers()
  })

  it('loads host.execution config, hides subordinate fields when disabled, and auto-saves on toggle', async () => {
    let serverState = makePayload({
      effective: {
        restartAutoResumeEnabled: false,
        restartAutoResumeTtlMinutes: 15,
        restartAutoResumeMaxAttempts: 2,
      },
      canManagePlatform: true,
    })

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === RESTART_AUTO_RESUME_LAYERS_URL && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify(serverState), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url === RESTART_AUTO_RESUME_PLATFORM_URL && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as { values: Partial<MockPayload['effective']> }
        serverState = makePayload({
          effective: { ...serverState.effective, ...body.values },
          canManagePlatform: true,
        })
        return new Response(JSON.stringify(serverState), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ error: 'NOT_FOUND' }), { status: 404 })
    })
    restoreFetch = installFetch(fetchMock)

    await act(async () => {
      root.render(<RestartAutoResumePanel locale="en-US" />)
    })
    await flushMicrotasks()

    expect(fetchMock).toHaveBeenCalledWith(RESTART_AUTO_RESUME_LAYERS_URL, { credentials: 'same-origin' })
    expect(dom.window.document.querySelector('[data-restart-auto-resume-panel="true"]')).not.toBeNull()
    expect(dom.window.document.querySelector('[data-schema-form="host-execution-restart-auto-resume"]')).not.toBeNull()
    expect(dom.window.document.querySelector('.cxf-form-actions')).toBeNull()
    expect(dom.window.document.querySelector('[data-schema-form-submit="true"]')).toBeNull()
    expect(dom.window.document.querySelector('[data-schema-form-reset="true"]')).toBeNull()

    // Progressive disclosure: TTL and maxAttempts hidden when disabled
    expect(getFieldRow('restartAutoResumeEnabled')).not.toBeNull()
    expect(getFieldRow('restartAutoResumeTtlMinutes')).toBeNull()
    expect(getFieldRow('restartAutoResumeMaxAttempts')).toBeNull()

    // Toggle enable -> immediate auto-save PUT + reveals subordinate fields
    const switchEl = getSwitchButton('restartAutoResumeEnabled')
    expect(switchEl).not.toBeNull()
    await act(async () => {
      switchEl!.click()
    })
    await flushMicrotasks()

    expect(getFieldRow('restartAutoResumeTtlMinutes')).not.toBeNull()
    expect(getFieldRow('restartAutoResumeMaxAttempts')).not.toBeNull()

    const putCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT')
    expect(putCall).toBeDefined()
    expect(putCall![0]).toBe(RESTART_AUTO_RESUME_PLATFORM_URL)
    expect(JSON.parse(String(putCall![1]?.body))).toEqual({
      values: { restartAutoResumeEnabled: true },
    })

    // Toggling off hides subordinate fields again and persists false
    await act(async () => {
      getSwitchButton('restartAutoResumeEnabled')!.click()
    })
    await flushMicrotasks()

    expect(getFieldRow('restartAutoResumeTtlMinutes')).toBeNull()
    expect(getFieldRow('restartAutoResumeMaxAttempts')).toBeNull()
    const putCalls = fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')
    expect(putCalls).toHaveLength(2)
    expect(JSON.parse(String(putCalls[1]![1]?.body))).toEqual({
      values: { restartAutoResumeEnabled: false },
    })
  })

  it('auto-saves valid numeric edits via PUT after debounce and ignores invalid drafts', async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === RESTART_AUTO_RESUME_LAYERS_URL) {
        return new Response(
          JSON.stringify(makePayload({
            effective: {
              restartAutoResumeEnabled: true,
              restartAutoResumeTtlMinutes: 15,
              restartAutoResumeMaxAttempts: 2,
            },
            canManagePlatform: true,
          })),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url === RESTART_AUTO_RESUME_PLATFORM_URL && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as { values: Partial<MockPayload['effective']> }
        return new Response(
          JSON.stringify(makePayload({
            effective: {
              restartAutoResumeEnabled: true,
              restartAutoResumeTtlMinutes: 15,
              restartAutoResumeMaxAttempts: 2,
              ...body.values,
            },
            canManagePlatform: true,
          })),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('', { status: 404 })
    })
    restoreFetch = installFetch(fetchMock)

    await act(async () => {
      root.render(<RestartAutoResumePanel locale="en-US" />)
      await Promise.resolve()
      await Promise.resolve()
    })

    const ttlInput = getFieldRow('restartAutoResumeTtlMinutes')?.querySelector<HTMLInputElement>('input')
    expect(ttlInput).toBeDefined()
    expect(ttlInput!.value).toBe('15')

    // Invalid out-of-range draft stays inline and does not trigger PUT
    await act(async () => {
      ttlInput!.focus()
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(ttlInput, '999')
      ttlInput!.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
      ttlInput!.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0)

    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(ttlInput, '30')
      ttlInput!.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
      ttlInput!.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    })

    // Before debounce elapses, PUT has not fired yet
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(600)
      await Promise.resolve()
      await Promise.resolve()
    })

    const putCalls = fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')
    expect(putCalls).toHaveLength(1)
    expect(JSON.parse(String(putCalls[0]![1]?.body))).toEqual({
      values: { restartAutoResumeTtlMinutes: 30 },
    })
  })

  it('renders read-only state for non-admin users and prevents mutations', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify(makePayload({
          effective: {
            restartAutoResumeEnabled: true,
            restartAutoResumeTtlMinutes: 20,
            restartAutoResumeMaxAttempts: 3,
          },
          canManagePlatform: false,
        })),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    )
    restoreFetch = installFetch(fetchMock)

    await act(async () => {
      root.render(<RestartAutoResumePanel locale="en-US" />)
    })
    await flushMicrotasks()

    expect(dom.window.document.body.textContent).toContain('Admin only')
    const switchEl = getSwitchButton('restartAutoResumeEnabled')
    expect(switchEl).not.toBeNull()
    expect(switchEl!.className).toContain('t-is-disabled')

    const ttlInput = getFieldRow('restartAutoResumeTtlMinutes')?.querySelector<HTMLInputElement>('input')
    const attemptsInput = getFieldRow('restartAutoResumeMaxAttempts')?.querySelector<HTMLInputElement>('input')
    expect(ttlInput?.disabled).toBe(true)
    expect(attemptsInput?.disabled).toBe(true)

    await act(async () => {
      switchEl!.click()
    })
    await flushMicrotasks()

    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0)
  })

  it('renders Chinese copy for zh-CN locale and English copy for en-US locale', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify(makePayload({
          effective: {
            restartAutoResumeEnabled: true,
            restartAutoResumeTtlMinutes: 15,
            restartAutoResumeMaxAttempts: 2,
          },
          canManagePlatform: false,
        })),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    )
    restoreFetch = installFetch(fetchMock)

    await act(async () => {
      root.render(<RestartAutoResumePanel locale="zh-CN" />)
    })
    await flushMicrotasks()

    const zhText = dom.window.document.body.textContent ?? ''
    expect(zhText).toContain('重启后自动恢复')
    expect(zhText).toContain('启用自动恢复')
    expect(zhText).toContain('恢复窗口（分钟）')
    expect(zhText).toContain('最大恢复次数')
    expect(zhText).toContain('仅管理员可修改')

    await act(async () => {
      root.render(<RestartAutoResumePanel locale="en-US" />)
    })
    await flushMicrotasks()

    const enText = dom.window.document.body.textContent ?? ''
    expect(enText).toContain('Restart Auto-Resume')
    expect(enText).toContain('Enable auto-resume')
    expect(enText).toContain('Recovery window (minutes)')
    expect(enText).toContain('Maximum attempts')
    expect(enText).toContain('Admin only')
  })

  it('stays hidden gracefully on 404 or network errors', async () => {
    const fetch404 = vi.fn(async () => new Response('', { status: 404 }))
    restoreFetch = installFetch(fetch404)

    await act(async () => {
      root.render(<RestartAutoResumePanel locale="en-US" />)
    })
    await flushMicrotasks()
    expect(dom.window.document.querySelector('[data-restart-auto-resume-panel="true"]')).toBeNull()

    restoreFetch()
    const fetchErr = vi.fn(async () => {
      throw new Error('offline')
    })
    restoreFetch = installFetch(fetchErr)

    await act(async () => {
      root.render(<RestartAutoResumePanel locale="zh-CN" />)
    })
    await flushMicrotasks()
    expect(dom.window.document.querySelector('[data-restart-auto-resume-panel="true"]')).toBeNull()
  })
})
