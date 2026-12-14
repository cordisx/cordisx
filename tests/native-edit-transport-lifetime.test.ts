import { expect, it, vi } from 'vitest'
import { harness, message, settle } from './fixtures/native-model-provider-transport-harness.js'

it('retains exact edit admission through native submit-inert metadata reads without authorizing a modal', async () => {
  let held: Record<string, unknown> | undefined
  let wait = false
  const navigate = vi.fn()
  const h = await harness(
    (request, view) => {
      if (request.method !== 'thread/turns/list') return
      if (wait && (request.params as any).itemsView === 'full') {
        held = request
        return true
      }
      queueMicrotask(() =>
        message(view, {
          type: 'mcp-response',
          hostId: 'local',
          message: {
            id: request.id,
            result: {
              data: [{
                id: 'settled',
                status: 'completed',
                items: [{ type: 'userMessage', content: [{ type: 'text', text: 'original' }] }],
              }],
            },
          },
        })
      )
      return true
    },
    undefined,
    undefined,
    true,
    navigate,
  )
  try {
    const projection = await h.channel.selectionRead.mock.results.at(-1)!.value
    h.channel.submissionPrepare.mockResolvedValue({
      status: 'allow-original',
      operationToken: 'edit-transport-token',
      projection,
      continuation: { sourceThreadId: 'thread-1', threadId: 'branch' },
    })
    const root = h.trigger.closest<HTMLElement>('[data-codex-composer-root]')!
    const layout = h.dom.window.document.createElement('section')
    layout.setAttribute('data-composer-layout', '')
    layout.setAttribute('role', 'presentation')
    const footer = h.trigger.closest('footer')!
    root.append(layout)
    layout.append(footer)
    await settle()
    wait = true
    const manager = {
      resumeConversation: vi.fn(async () => ({ status: 'ready' })),
      getFollowUpContext: vi.fn(async () => ({ [Symbol.dispose]: vi.fn() })),
      startTurn: vi.fn(async () => undefined),
    }
    const pending = (globalThis as any).__cordisxNativeEditLastUserTurn({
      hostId: 'local',
      threadId: 'thread-1',
      manager,
      options: { message: 'edited', turnId: 'settled' },
    }, vi.fn())
    for (let n = 0; !held && n < 20; n++) await settle()
    expect(held).toBeDefined()
    layout.setAttribute('inert', '')
    await settle()
    expect(h.transport.getSnapshot().available).toBe(true)
    message(h.dom.window, {
      type: 'mcp-response',
      hostId: 'local',
      message: {
        id: held!.id,
        result: {
          data: [{
            id: 'settled',
            status: 'completed',
            items: [{ type: 'userMessage', content: [{ type: 'text', text: 'original' }] }],
          }],
        },
      },
    })
    await pending
    expect(h.channel.submissionPrepare).toHaveBeenCalledOnce()
    expect(manager.startTurn).toHaveBeenCalledOnce()
    expect(navigate).toHaveBeenCalledWith('branch')
    const dialog = h.dom.window.document.createElement('aside')
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-modal', 'true')
    dialog.getClientRects = () => [{ width: 20, height: 20 }] as any
    h.dom.window.document.body.append(dialog)
    await settle()
    expect(h.transport.getSnapshot().available).toBe(false)
  } finally {
    h.transport.dispose()
    h.dom.window.close()
  }
})
