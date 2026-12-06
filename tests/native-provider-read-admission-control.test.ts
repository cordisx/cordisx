import { JSDOM } from 'jsdom'
import { describe, expect, it, vi } from 'vitest'
import { locateNativeModelSelectionControl } from '../packages/cli/src/renderer/adapter/native-model-provider-seat.js'
import { nativeProviderSelectionAuthority } from '../packages/cli/src/renderer/native-provider-selection-authority.js'
import {
  NativeProviderSelectionClient,
  type NativeProviderSelectionCommandChannel,
  type NativeProviderSelectionProjection,
} from '../packages/cli/src/renderer/native-provider-selection-client.js'
import { composer } from './fixtures/native-model-provider-composer.js'

const scope = {
  targetId: 'target',
  rendererGeneration: 'renderer',
  navigationGeneration: 1,
  composerId: 'composer',
  threadId: 'thread',
}
const action = {
  target: 'local',
  thread: 'thread',
  response: false,
  followUp: 'local',
  followUpThread: 'thread',
  defaultAction: 'steer',
  explicitAction: undefined,
  edit: undefined,
  promptOverride: false,
}
const projection: NativeProviderSelectionProjection = {
  available: true,
  revision: 1,
  effective: { providerId: 'provider-a', model: 'model-a' },
}

async function fixture(controlAvailable: boolean, connectedVisibleTrigger = false) {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'app://-/index.html' })
  const { trigger } = composer(dom.window.document, 'thread')
  const composerRoot = trigger.closest<HTMLElement>('[data-codex-composer-root]')!
  const footer = trigger.closest<HTMLElement>('[data-composer-footer-responsive]')!
  const layout = dom.window.document.createElement('div')
  layout.dataset.composerLayout = ''
  layout.setAttribute('role', 'presentation')
  footer.before(layout)
  layout.append(footer)
  // The old visible trigger can be detached before the transport publishes new state.
  const staleVisibleTrigger = dom.window.document.createElement('button')
  const state = { available: true, busy: false, modelProvider: 'provider-a', model: 'model-a' }
  const authority = (allowSubmitInertComposer = false) =>
    nativeProviderSelectionAuthority({
      scope,
      state,
      turnBusy: false,
      control: controlAvailable && !layout.hasAttribute('inert')
        ? locateNativeModelSelectionControl(trigger)
        : undefined,
      visibleTrigger: connectedVisibleTrigger ? trigger : staleVisibleTrigger,
      composer: composerRoot,
      allowSubmitInertComposer,
    })
  const channel = {
    selectionRead: vi.fn(async () => projection),
    submissionPrepare: vi.fn(async () => ({ status: 'pass-through' as const })),
    submissionCancel: vi.fn(async () => undefined),
  } as unknown as NativeProviderSelectionCommandChannel
  const notice = vi.fn()
  const client = new NativeProviderSelectionClient(channel, authority, notice, vi.fn(async () => {}))
  await client.refresh()
  return { dom, trigger, layout, authority, channel, client, notice }
}

describe('native selection read admission', () => {
  it.each(
    [
      ['allow-original', false],
      ['allow-original', true],
      ['pass-through', false],
      ['pass-through', true],
    ] as const,
  )(
    'keeps one %s send across a read starting after prepare (prior read %s)',
    async (status, prior) => {
      const h = await fixture(true)
      const grant = Promise.withResolvers<Awaited<ReturnType<typeof h.channel.submissionPrepare>>>()
      const first = Promise.withResolvers<NativeProviderSelectionProjection>()
      const second = Promise.withResolvers<NativeProviderSelectionProjection>()
      const token = 'matching-remote-grant-once'
      try {
        vi.mocked(h.channel.submissionPrepare).mockReturnValueOnce(grant.promise)
        if (prior) vi.mocked(h.channel.selectionRead).mockReturnValueOnce(first.promise)
        const earlyRead = prior ? h.client.refresh() : undefined
        const send = h.client.submitHook(action)
        first.resolve(projection)
        await earlyRead
        await vi.waitFor(() => expect(h.channel.submissionPrepare).toHaveBeenCalledOnce())
        vi.mocked(h.channel.selectionRead).mockReturnValueOnce(second.promise)
        const lateRead = h.client.refresh()
        grant.resolve(status === 'allow-original' ? { status, operationToken: token } : { status })
        await new Promise(resolve => setTimeout(resolve, 10))
        second.resolve(projection)
        await lateRead
        expect(await send).toEqual(
          status === 'allow-original' ? { allow: true, operationToken: token } : { allow: true },
        )
        expect(h.channel.submissionPrepare).toHaveBeenCalledOnce()
        expect(h.channel.submissionCancel).not.toHaveBeenCalled()
      } finally {
        second.resolve(projection)
        h.client.dispose()
        h.dom.window.close()
      }
    },
  )

  it.each(['timeout', 'replaced'] as const)(
    'does not make a Host-bound send wait for a later UI read (%s)',
    async outcome => {
      const h = await fixture(true)
      const grant = Promise.withResolvers<Awaited<ReturnType<typeof h.channel.submissionPrepare>>>()
      const pending = Promise.withResolvers<NativeProviderSelectionProjection>()
      const token = 'unused-exact-remote-token'
      try {
        vi.useFakeTimers()
        vi.mocked(h.channel.submissionPrepare).mockReturnValueOnce(grant.promise)
        const send = h.client.submitHook(action)
        await vi.advanceTimersByTimeAsync(0)
        expect(h.channel.submissionPrepare).toHaveBeenCalledOnce()
        vi.mocked(h.channel.selectionRead).mockReturnValueOnce(pending.promise)
        const refresh = h.client.refresh()
        grant.resolve({ status: 'allow-original', operationToken: token })
        await vi.advanceTimersByTimeAsync(0)
        if (outcome === 'timeout') await vi.advanceTimersByTimeAsync(2_001)
        pending.resolve(outcome === 'timeout' ? projection : { ...projection, revision: projection.revision + 1 })
        await refresh
        // The Host checks its current revision, target and lease when the token is consumed.
        expect(await send).toEqual({ allow: true, operationToken: token })
        expect(h.channel.submissionCancel).not.toHaveBeenCalled()
        expect(h.notice).not.toHaveBeenCalled()
        expect(h.channel.submissionPrepare).toHaveBeenCalledOnce()
      } finally {
        pending.resolve(projection)
        vi.useRealTimers()
        h.client.dispose()
        h.dom.window.close()
      }
    },
  )

  it('fences a changed native model while the transport still reports the old model', async () => {
    const h = await fixture(true)
    try {
      const before = h.authority()
      let finish!: (value: NativeProviderSelectionProjection) => void
      vi.mocked(h.channel.selectionRead).mockReturnValueOnce(
        new Promise(resolve => {
          finish = resolve
        }),
      )
      const refresh = h.client.refresh()
      const send = h.client.submitHook(action)
      const props = (h.trigger as any).__reactFiber$test.return.memoizedProps
      props.model = 'model-b'
      const after = h.authority()
      expect(after.effective).toEqual(before.effective)
      expect(after.nativeControlSignature).not.toBe(before.nativeControlSignature)
      finish(projection)
      await refresh
      expect(await send).toEqual({ allow: false })
      expect(h.notice).toHaveBeenCalledExactlyOnceWith('CX-SEND-CONTROLS')
      expect(h.channel.submissionPrepare).not.toHaveBeenCalled()
    } finally {
      h.client.dispose()
      h.dom.window.close()
    }
  })

  it('does not treat an unreadable native control as an unchanged real composer', async () => {
    const h = await fixture(false)
    try {
      expect(h.authority().nativeControlSignature).toBeUndefined()
      let finish!: (value: NativeProviderSelectionProjection) => void
      vi.mocked(h.channel.selectionRead).mockReturnValueOnce(
        new Promise(resolve => {
          finish = resolve
        }),
      )
      const refresh = h.client.refresh()
      expect(await h.client.submitHook(action)).toEqual({ allow: false })
      finish(projection)
      await refresh
      expect(h.channel.submissionPrepare).not.toHaveBeenCalled()
    } finally {
      h.client.dispose()
      h.dom.window.close()
    }
  })

  it('reads the owned native control when only its layout becomes inert during Send', async () => {
    const h = await fixture(true, true)
    try {
      h.layout.setAttribute('inert', '')
      expect(h.authority().nativeControlSignature).toBeUndefined()
      expect(h.authority(true).nativeControlSignature).toBeDefined()
      vi.mocked(h.channel.submissionPrepare).mockResolvedValueOnce({
        status: 'allow-original',
        operationToken: 'exact-remote-operation-token',
      })
      expect(await h.client.submitHook(action)).toEqual({
        allow: true,
        operationToken: 'exact-remote-operation-token',
      })
    } finally {
      h.client.dispose()
      h.dom.window.close()
    }
  })

  it('waits for an existing selection read while the submitting composer is inert', async () => {
    const h = await fixture(true, true)
    try {
      let finish!: (value: NativeProviderSelectionProjection) => void
      vi.mocked(h.channel.selectionRead).mockReturnValueOnce(
        new Promise(resolve => {
          finish = resolve
        }),
      )
      const refresh = h.client.refresh()
      h.layout.setAttribute('inert', '')
      vi.mocked(h.channel.submissionPrepare).mockResolvedValueOnce({
        status: 'allow-original',
        operationToken: 'exact-remote-operation-token',
      })
      const send = h.client.submitHook(action)
      expect(h.channel.submissionPrepare).not.toHaveBeenCalled()
      finish(projection)
      await refresh
      expect(await send).toEqual({ allow: true, operationToken: 'exact-remote-operation-token' })
    } finally {
      h.client.dispose()
      h.dom.window.close()
    }
  })

  it.each(['model', 'modal', 'outer-inert'] as const)(
    'retains the Host-bound Send if %s changes after submission',
    async change => {
      const h = await fixture(true, true)
      try {
        h.layout.setAttribute('inert', '')
        let finish!: (value: Awaited<ReturnType<NativeProviderSelectionCommandChannel['submissionPrepare']>>) => void
        vi.mocked(h.channel.submissionPrepare).mockReturnValueOnce(
          new Promise(resolve => {
            finish = resolve
          }),
        )
        const send = h.client.submitHook(action)
        await vi.waitFor(() => expect(h.channel.submissionPrepare).toHaveBeenCalledOnce())
        if (change === 'model') (h.trigger as any).__reactFiber$test.return.memoizedProps.model = 'model-b'
        if (change === 'outer-inert') h.dom.window.document.body.setAttribute('inert', '')
        if (change === 'modal') {
          const dialog = h.dom.window.document.createElement('div')
          dialog.setAttribute('role', 'dialog')
          dialog.setAttribute('aria-modal', 'true')
          dialog.getClientRects = () => [{ width: 100, height: 100 }] as unknown as DOMRectList
          h.dom.window.document.body.append(dialog)
        }
        finish({ status: 'allow-original', operationToken: 'exact-remote-operation-token' })
        if (change === 'model') {
          // A direct native choice during preparation invalidates the older user intent.
          expect(await send).toEqual({ allow: false })
          expect(h.channel.submissionCancel).toHaveBeenCalledWith(expect.objectContaining({
            id: 'exact-remote-operation-token',
          }))
        } else {
          // A later modal or inert layout alone does not change the bound destination.
          expect(await send).toEqual({ allow: true, operationToken: 'exact-remote-operation-token' })
          expect(h.channel.submissionCancel).not.toHaveBeenCalled()
        }
      } finally {
        h.client.dispose()
        h.dom.window.close()
      }
    },
  )
})
