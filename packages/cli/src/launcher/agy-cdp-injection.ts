import { AGY_CDP_BINDING_NAME, buildAgyInjectedRendererScript } from './agy-cdp-renderer-script.js'
import type { AgyGatewayPublicState } from './agy-gateway-server.js'
import { CdpSession, type CdpTarget, removeCdpFutureScript } from './cdp-session.js'

export { AGY_CDP_BINDING_NAME, buildAgyInjectedRendererScript }

export interface AgyCdpInjectionOptions {
  readonly debugPort: number
  readonly getState: (forceRefresh?: boolean) => Promise<AgyGatewayPublicState>
  readonly setActiveProvider: (input: {
    readonly serviceId: string
    readonly modelId?: string
  }) => Promise<AgyGatewayPublicState>
  readonly subscribeState?: (listener: (state: AgyGatewayPublicState) => void) => () => void
  readonly verifyOwnership?: () => Promise<boolean>
  readonly onExternalOpen?: (url: string) => void
  /** Called with each verified owned Hub page origin so the embed proxy can allow it as a frame ancestor. */
  readonly onHubOrigin?: (origin: string) => void
  readonly pollIntervalMs?: number
  readonly defaultRoute?: string
}

export interface AgyCdpInjectionHandle {
  readonly cdpEndpoint: string
  attachedTargetIds(): readonly string[]
  pushState(state: AgyGatewayPublicState): Promise<void>
  reconcileOnce(): Promise<void>
  dispose(): Promise<void>
}

interface AttachedTargetRecord {
  readonly targetId: string
  readonly session: CdpSession
  readonly scriptIdentifier?: string
  readonly unbindEvents: readonly (() => void)[]
}

export function isEligibleAgyHubTarget(target: CdpTarget): boolean {
  if (target.type !== 'page' || !target.webSocketDebuggerUrl) return false
  if (!target.url) return false
  if (
    target.url.startsWith('devtools://')
    || target.url.startsWith('chrome-devtools://')
    || target.url.startsWith('chrome-extension://')
    || target.url.startsWith('agy-mcp-app://')
  ) {
    return false
  }
  try {
    const parsed = new URL(target.url)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
  } catch {
    return false
  }
}

export async function startAgyCdpInjection(options: AgyCdpInjectionOptions): Promise<AgyCdpInjectionHandle> {
  const cdpEndpoint = `http://127.0.0.1:${options.debugPort}`
  const defaultRoute = options.defaultRoute ?? '/manager/plugins'
  const attached = new Map<string, AttachedTargetRecord>()
  let disposed = false
  let reconciling: Promise<void> | undefined

  const assertOwned = async (): Promise<boolean> => {
    if (disposed) return false
    if (!options.verifyOwnership) return true
    return await options.verifyOwnership().catch(() => false)
  }

  const handleBindingCall = async (session: CdpSession, rawPayload: unknown) => {
    if (typeof rawPayload !== 'string' || !await assertOwned()) return
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(rawPayload) as Record<string, unknown>
    } catch {
      return
    }
    const callId = typeof parsed.id === 'string' ? parsed.id : ''
    const reply = async (ok: boolean, value: unknown, error?: string) => {
      if (!callId || session.isClosed()) return
      await session.send('Runtime.evaluate', {
        expression: `window.__cordisxAgyDesktop?.resolveBridgeReply(${JSON.stringify(callId)}, ${JSON.stringify(ok)}, ${
          JSON.stringify(value ?? null)
        }, ${JSON.stringify(error ?? null)})`,
        returnByValue: true,
      }).catch(() => undefined)
    }

    try {
      if (parsed.action === 'get-state') {
        const state = await options.getState(true)
        await reply(true, state)
        return
      }
      if (parsed.action === 'set-provider') {
        if (typeof parsed.serviceId !== 'string' || !parsed.serviceId.trim()) {
          await reply(false, null, 'serviceId is required')
          return
        }
        const nextState = await options.setActiveProvider({
          serviceId: parsed.serviceId.trim(),
          ...(typeof parsed.modelId === 'string' && parsed.modelId.trim() ? { modelId: parsed.modelId.trim() } : {}),
        })
        await reply(true, nextState)
        await pushStateToAll(nextState)
        return
      }
      if (parsed.action === 'open-external' && typeof parsed.url === 'string') {
        options.onExternalOpen?.(parsed.url)
        await reply(true, { opened: true })
        return
      }
      await reply(false, null, 'Unsupported action')
    } catch (error) {
      await reply(false, null, error instanceof Error ? error.message : String(error))
    }
  }

  const attachTarget = async (target: CdpTarget) => {
    if (disposed || attached.has(target.id) || !target.webSocketDebuggerUrl) return
    const wsUrl = new URL(target.webSocketDebuggerUrl)
    if (wsUrl.protocol !== 'ws:' || wsUrl.hostname !== '127.0.0.1' || wsUrl.port !== String(options.debugPort)) {
      return
    }
    if (!await assertOwned()) return

    try {
      options.onHubOrigin?.(new URL(target.url!).origin)
    } catch { /* Eligibility already validated the Hub URL. */ }

    const session = await CdpSession.connect(wsUrl.href)
    try {
      if (!await assertOwned()) {
        session.close()
        return
      }
      await session.send('Page.enable')
      await session.send('Runtime.enable')
      // Antigravity Hub index.html sets `<meta http-equiv="Content-Security-Policy" content="frame-src 'none'; child-src 'none'">`.
      // Enable CDP bypass on the owned Hub session so the loopback CordisX Web Manager iframe renders cleanly.
      await session.send('Page.setBypassCSP', { enabled: true }).catch(() => undefined)
      await session.send('Runtime.addBinding', { name: AGY_CDP_BINDING_NAME })

      const initialState = await options.getState()
      const source = buildAgyInjectedRendererScript({ initialState, defaultRoute })
      const added: Record<string, unknown> = await session.send('Page.addScriptToEvaluateOnNewDocument', { source })
        .catch(() => ({}))
      const scriptIdentifier = typeof added.identifier === 'string' ? added.identifier : undefined

      const unbindBinding = session.onEvent('Runtime.bindingCalled', params => {
        if (params.name === AGY_CDP_BINDING_NAME) {
          void handleBindingCall(session, params.payload)
        }
      })
      const unbindLoad = session.onEvent('Page.loadEventFired', () => {
        void (async () => {
          if (disposed || session.isClosed() || !await assertOwned()) return
          const latest = await options.getState().catch(() => initialState)
          const freshScript = buildAgyInjectedRendererScript({ initialState: latest, defaultRoute })
          await session.send('Runtime.evaluate', {
            expression: freshScript,
            returnByValue: true,
            allowUnsafeEvalBlockedByCSP: true,
          }).catch(() => undefined)
        })()
      })
      const unbindClose = session.onClose(() => {
        attached.delete(target.id)
      })

      // Chromium applies `Page.setBypassCSP` on document navigation commit. If the Hub page already committed
      // `<meta http-equiv="Content-Security-Policy" content="frame-src 'none'...">` before CDP attached at boot,
      // perform a single sessionStorage-guarded reload so the loopback Web Manager modal iframe can mount.
      const needsOneTimeCspReload = await session.send('Runtime.evaluate', {
        expression: `(() => {
          const metas = Array.from(document.querySelectorAll('meta[http-equiv]'));
          const blocksFrames = metas.some(m =>
            String(m.getAttribute('http-equiv') || '').toLowerCase() === 'content-security-policy'
            && /frame-src\\s+'none'|child-src\\s+'none'/iu.test(String(m.getAttribute('content') || ''))
          );
          if (!blocksFrames) return false;
          try {
            if (window.sessionStorage.getItem('__cordisx_agy_csp_reloaded') === '1') return false;
            window.sessionStorage.setItem('__cordisx_agy_csp_reloaded', '1');
          } catch { return false; }
          return true;
        })()`,
        returnByValue: true,
        allowUnsafeEvalBlockedByCSP: true,
      }).then(res => Boolean((res.result as { value?: unknown } | undefined)?.value)).catch(() => false)

      if (needsOneTimeCspReload) {
        const reloaded = new Promise<void>(resolve => {
          let off = () => {}
          const timer = setTimeout(() => {
            off()
            resolve()
          }, 4_000)
          off = session.onEvent('Page.loadEventFired', () => {
            clearTimeout(timer)
            off()
            resolve()
          })
        })
        await session.send('Page.reload', { ignoreCache: false }).catch(() => undefined)
        await reloaded
      }

      await session.send('Runtime.evaluate', {
        expression: source,
        returnByValue: true,
        allowUnsafeEvalBlockedByCSP: true,
      })

      attached.set(target.id, {
        targetId: target.id,
        session,
        ...(scriptIdentifier === undefined ? {} : { scriptIdentifier }),
        unbindEvents: [unbindBinding, unbindLoad, unbindClose],
      })
    } catch {
      session.close()
    }
  }

  const reconcileOnce = async (): Promise<void> => {
    if (disposed) return
    if (reconciling) return await reconciling
    reconciling = (async () => {
      if (!await assertOwned()) return
      let targets: readonly CdpTarget[]
      try {
        const res = await fetch(`${cdpEndpoint}/json/list`, { signal: AbortSignal.timeout(2_000) })
        if (!res.ok) return
        const json: unknown = await res.json()
        if (!Array.isArray(json)) return
        targets = json as readonly CdpTarget[]
      } catch {
        return
      }
      const eligible = targets.filter(isEligibleAgyHubTarget)
      for (const target of eligible) {
        if (!attached.has(target.id)) {
          await attachTarget(target)
        }
      }
    })().finally(() => {
      reconciling = undefined
    })
    await reconciling
  }

  const pushStateToAll = async (state: AgyGatewayPublicState): Promise<void> => {
    if (disposed) return
    const expression = `window.__cordisxAgyDesktop?.updateState(${JSON.stringify(state)})`
    await Promise.allSettled(
      [...attached.values()].map(async record => {
        if (record.session.isClosed()) return
        await record.session.send('Runtime.evaluate', {
          expression,
          returnByValue: true,
          allowUnsafeEvalBlockedByCSP: true,
        })
      }),
    )
  }

  const unsubscribeState = options.subscribeState?.(state => {
    void pushStateToAll(state)
  })

  await reconcileOnce()
  const interval = setInterval(() => {
    void reconcileOnce()
  }, options.pollIntervalMs ?? 1_500)
  interval.unref?.()

  return {
    cdpEndpoint,
    attachedTargetIds() {
      return [...attached.keys()]
    },
    async pushState(state) {
      await pushStateToAll(state)
    },
    async reconcileOnce() {
      await reconcileOnce()
    },
    async dispose() {
      if (disposed) return
      disposed = true
      clearInterval(interval)
      unsubscribeState?.()
      const records = [...attached.values()]
      attached.clear()
      await Promise.allSettled(
        records.map(async record => {
          for (const unbind of record.unbindEvents) unbind()
          if (!record.session.isClosed()) {
            if (record.scriptIdentifier) {
              await removeCdpFutureScript(record.session, record.scriptIdentifier).catch(() => undefined)
            }
            await record.session.send('Runtime.evaluate', {
              expression: 'window.__cordisxAgyDesktop?.dispose?.()',
              returnByValue: true,
              allowUnsafeEvalBlockedByCSP: true,
            }).catch(() => undefined)
            await record.session.send('Page.setBypassCSP', { enabled: false }).catch(() => undefined)
            record.session.close()
          }
        }),
      )
    },
  }
}
