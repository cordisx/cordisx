import { describe, expect, it } from 'vitest'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { evaluateGuestRendererBinding } from '../packages/cli/src/cli/manager-auth-principal.js'
import { createServiceRendererTasks } from '../packages/cli/src/cli/service-renderer-tasks.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V13 } from '../packages/cli/src/runtime-exact-request-permissions.js'
import { ManagerContentPage } from '../packages/cli/src/renderer/manager/pages/ManagerContentPage.js'
import { ManagerFrame } from '../packages/cli/src/renderer/manager/components/ManagerFrame.js'

describe('Guest Read-Only Runtime & Scoped Task Read', () => {
  it('mounts guest ManagerContentPage without headerActionsSeat, hides sidebar in ManagerFrame, and allows read-only plugin-management ops', async () => {
    const guestPrincipal = {
      kind: 'guest' as const,
      role: 'viewer' as const,
      shareId: 'sh-guest-mount',
      scope: {
        kind: 'session' as const,
        providerId: 'fm-aiden',
        remoteSessionId: 'sess-guest-1',
        allowLiveStream: true,
      },
    }
    expect(
      evaluateGuestRendererBinding(
        guestPrincipal,
        'plugin-management',
        JSON.stringify({ operation: { kind: 'query' } }),
      )
        .allowed,
    ).toBe(true)
    expect(
      evaluateGuestRendererBinding(
        guestPrincipal,
        'plugin-management',
        JSON.stringify({ operation: { kind: 'query-catalog' } }),
      ).allowed,
    ).toBe(true)
    expect(
      evaluateGuestRendererBinding(
        guestPrincipal,
        'plugin-management',
        JSON.stringify({ operation: { kind: 'install' } }),
      ).allowed,
    ).toBe(false)

    const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://10.37.51.228:19646/share/sh-guest-mount' })
    const prevWindow = globalThis.window
    const prevDocument = globalThis.document
    const prevHTMLElement = globalThis.HTMLElement
    const prevAct = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT
    Object.assign(globalThis, {
      window: dom.window,
      document: dom.window.document,
      HTMLElement: dom.window.HTMLElement,
      IS_REACT_ACT_ENVIRONMENT: true,
    })
    const host = dom.window.document.createElement('div')
    dom.window.document.body.appendChild(host)
    const root = createRoot(host)
    const mountedCalls: Array<{ id: string; ref: unknown }> = []
    const model = {
      mountManagerContent: async (id: string, ref: unknown, seat: HTMLElement) => {
        mountedCalls.push({ id, ref })
        seat.textContent = 'Guest Conversations Ready'
        return { abort: () => {} }
      },
      closeManagerContent: async () => {},
    } as never
    const router = {
      route: {
        kind: 'manager-content' as const,
        id: 'conversations:open-web',
        reference: { path: 'web-chat-session', params: { providerId: 'fm-aiden', sessionId: 'sess-guest-1' } },
      },
      navigate: () => {},
      replace: () => {},
      back: () => {},
      openDetail: () => {},
      capture: () => [],
      restore: () => {},
    } as never
    try {
      await act(async () => {
        root.render(
          createElement(
            ManagerFrame,
            {
              standaloneMode: true,
              standaloneApplication: true,
              standaloneNavigationCollapsed: true,
              workspaceMode: false,
              open: true,
              surface: 'modal',
              locale: 'zh-CN',
              sidebar: null,
              header: null,
            },
            createElement(ManagerContentPage, {
              model,
              router,
              locale: 'zh-CN',
              headerActionsSeat: undefined,
            }),
          ),
        )
        await Promise.resolve()
      })
      expect(host.querySelector('.cxr-sidebar')).toBeNull()
      expect(host.querySelector('.cxr-dialog')?.getAttribute('data-standalone-no-sidebar')).toBe('true')
      expect(mountedCalls).toHaveLength(1)
      expect(mountedCalls[0]?.id).toBe('conversations:open-web')
      expect(host.textContent).toContain('Guest Conversations Ready')
    } finally {
      await act(async () => {
        root.unmount()
      })
      host.remove()
      dom.window.close()
      Object.assign(globalThis, {
        window: prevWindow,
        document: prevDocument,
        HTMLElement: prevHTMLElement,
        IS_REACT_ACT_ENVIRONMENT: prevAct,
      })
    }
  })

  it('executes createServiceRendererTasks operation=read for guestReadOnly with initial=true and webContinuation present', async () => {
    const digest = `sha256:${'a'.repeat(64)}` as const
    const token = 'b'.repeat(64)
    const identity = { id: 'conversations', source: 'https://example.test/conversations' }
    const evidence = {
      kind: 'installed',
      identity,
      ownerIdentity: identity,
      moduleGeneration: 'gen-conv-1',
      digest,
      artifact: { version: '1.0.3', integrity: digest },
      policies: [],
      isCurrent: () => true,
    }
    const channel = createServiceRendererTasks({
      homeDir: '/tmp/cordisx-guest-task-test',
      profileId: 'default',
      documents: {
        principal: () => ({
          kind: 'active',
          identity,
          ownerIdentity: identity,
          moduleGeneration: 'gen-conv-1',
          isCurrent: () => true,
        }),
      } as never,
      bootstrap: {
        permissionAccess: {
          isGuestReadOnly: () => true,
          initialModel: () => ({
            evidence,
            snapshot: [],
            isCurrent: () => true,
            verifyCurrent: async () => true,
          }),
          evidence: () => {
            throw new Error('renderer-permission-handoff-unavailable')
          },
          snapshot: () => [],
          isCurrentEvidence: () => true,
          runtimeOnceGrants: {
            consume: () => false,
            consumeActivation: () => false,
          },
        },
      } as never,
      loadPackage: async () =>
        ({
          identitySource: identity.source,
          digest,
          artifactIntegrity: digest,
          manifest: {
            id: 'conversations',
            version: '1.0.3',
            runtimeManifest: {
              $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V13,
              schemaVersion: 13,
              id: 'conversations',
              services: [],
              capabilities: [
                {
                  name: 'tasks.catalog.read',
                  required: true,
                  scope: {},
                },
                {
                  name: 'tasks.content.read',
                  required: false,
                  scope: { runtime: 'exact-request' },
                },
              ],
            },
          },
        }) as never,
      platform: {
        listTasks: async () => ({ ok: true, value: { sessions: [] } }),
        withExactProviderGeneration: async (_providerId: string, run: (adapter: never) => Promise<unknown>) =>
          await run({
            readTask: async () => ({
              ok: true,
              value: {
                ref: { providerId: 'fm-aiden', remoteSessionId: 'sess-guest-1' },
                model: { providerId: 'fm-aiden', modelId: 'gpt-5' },
                title: 'Shared Guest Session',
                cwd: '/workspace',
                messages: [{ id: 'm1', role: 'assistant', text: 'Hello guest!' }],
              },
            }),
          } as never),
        webContinuation: {
          reconnect: async () => {
            throw new Error('guest should not call webContinuation.reconnect')
          },
          events: async () => {
            throw new Error('guest should not call webContinuation.events')
          },
        },
      } as never,
    })

    const ctx = {
      profileId: 'default',
      ownerGeneration: 'owner-1',
      rendererId: 'r-guest-1',
      browserSessionId: 'bs-guest-1',
      admitted: false,
      signal: new AbortController().signal,
    } as never

    const prepared = channel.prepare(
      JSON.stringify({
        version: 1,
        requestId: 'req-guest-read-1',
        token,
        authorizationRequestId: 'auth-guest-1',
        operation: 'read',
        input: { session: { providerId: 'fm-aiden', remoteSessionId: 'sess-guest-1' } },
      }),
      ctx,
    )
    const result = await prepared.dispatch() as {
      ok: boolean
      value?: { ok: boolean; value?: { title?: string; messages?: Array<{ text: string }> } }
    }
    expect(result.ok).toBe(true)
    expect(result.value?.ok).toBe(true)
    expect(result.value?.value?.title).toBe('Shared Guest Session')
    expect(result.value?.value?.messages?.[0]?.text).toBe('Hello guest!')

    // Mutations must still be hard-rejected for guestReadOnly
    expect(() =>
      channel.prepare(
        JSON.stringify({
          version: 1,
          requestId: 'req-guest-submit-1',
          token,
          authorizationRequestId: 'auth-guest-2',
          operation: 'submit',
          input: { session: { providerId: 'fm-aiden', remoteSessionId: 'sess-guest-1' }, message: 'hack' },
        }),
        ctx,
      )
    ).toThrow('renderer-tasks-unavailable')
  })
})
