import { EmptyState } from '../../host-ui/EmptyState.js'
import { type KeyboardEvent, useEffect, useId, useRef, useState } from 'react'
import type { ManagerModel } from '../../manager.js'
import { HostBrandIcon } from '../../host-ui/HostBrandIcon.js'
import { ManagerRecordSummary } from '../../manager-record-summary.js'
import { managerCopy } from '../../ui-copy.js'
import type { ManagerRouter } from '../model/routes.js'

export function ManagerContentPage(
  { model, router, locale, headerActionsSeat }: {
    readonly model: ManagerModel
    readonly router: ManagerRouter
    readonly locale: string
    readonly headerActionsSeat?: HTMLElement | null | undefined
  },
) {
  const seat = useRef<HTMLDivElement>(null)
  const panelId = useId()
  const tabs = useRef(new Map<string, HTMLButtonElement>())
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading')
  const route = router.route
  const contributionId = route.kind === 'manager-content' ? route.id : undefined
  const presentation = contributionId === undefined || route.kind !== 'manager-content'
    ? undefined
    : model.managerContentPresentation?.(contributionId, route.reference)
  const activeTab = presentation?.tabs.find(tab => tab.active)
  const activeMount = useRef<Awaited<ReturnType<NonNullable<ManagerModel['mountManagerContent']>>> | undefined>(
    undefined,
  )
  const source = route.kind === 'manager-content' ? route.sourceKey : undefined
  useEffect(() => {
    if (contributionId === undefined || headerActionsSeat === null) return
    return () => {
      activeMount.current?.abort()
      activeMount.current = undefined
      void model.closeManagerContent?.()
    }
  }, [model, contributionId, source, headerActionsSeat])
  useEffect(() => {
    if (route.kind !== 'manager-content' || seat.current === null) return
    // A Host-owned header is still mounting. Do not initialize and immediately
    // abort the plugin page before its action seat is available.
    if (headerActionsSeat === null) return
    if (model.mountManagerContent === undefined) {
      setState('error')
      return
    }
    if (!activeMount.current) setState('loading')
    let disposed = false
    void model.mountManagerContent(route.id, route.reference, seat.current, {
      navigate: async reference => router.navigate({ ...route, reference }),
      ...(route.sourceKey ? { sourceKey: route.sourceKey } : {}),
      ...(router.address
        ? { link: (reference: typeof route.reference) => router.address?.({ ...route, reference }) }
        : {}),
      back: async () => router.back(),
      ...(headerActionsSeat == null ? {} : { headerActions: headerActionsSeat }),
    }).then(value => {
      if (disposed) return
      activeMount.current = value
      setState('ready')
    }).catch(() => {
      if (disposed) return
      activeMount.current?.abort()
      activeMount.current = undefined
      void model.closeManagerContent?.()
      setState('error')
    })
    return () => {
      disposed = true
    }
  }, [model, route, router, headerActionsSeat])
  const activateTab = (index: number) => {
    if (presentation === undefined || contributionId === undefined) return
    const tab = presentation.tabs[index]
    if (tab === undefined) return
    tabs.current.get(tab.id)?.focus({ preventScroll: true })
    router.replace({ kind: 'manager-content', id: contributionId, reference: tab.route })
  }
  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (presentation === undefined || presentation.tabs.length === 0) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      activateTab(index)
      return
    }
    const next = event.key === 'ArrowRight'
      ? (index + 1) % presentation.tabs.length
      : event.key === 'ArrowLeft'
      ? (index - 1 + presentation.tabs.length) % presentation.tabs.length
      : event.key === 'Home'
      ? 0
      : event.key === 'End'
      ? presentation.tabs.length - 1
      : undefined
    if (next === undefined) return
    event.preventDefault()
    activateTab(next)
  }
  return (
    <section className="cxr-page cxr-manager-content-page" data-manager-content-page="true">
      {presentation?.recordSummary === undefined
        ? null
        : <ManagerRecordSummary summary={presentation.recordSummary} locale={locale} />}
      {presentation === undefined || contributionId === undefined || presentation.tabs.length === 0
        ? null
        : (
          <div className="cxr-tabs" role="tablist" aria-label={presentation.title} data-manager-content-tabs="true">
            {presentation.tabs.map((tab, index) => (
              <button
                key={tab.id}
                id={`${panelId}-${tab.id}`}
                ref={node => {
                  if (node === null) tabs.current.delete(tab.id)
                  else tabs.current.set(tab.id, node)
                }}
                type="button"
                role="tab"
                data-manager-content-tab={tab.id}
                aria-selected={tab.active}
                aria-controls={panelId}
                tabIndex={tab.active ? 0 : -1}
                onKeyDown={event => onTabKeyDown(event, index)}
                onClick={() => router.replace({ kind: 'manager-content', id: contributionId, reference: tab.route })}
              >
                <HostBrandIcon icon={tab.icon} />
                <span>{tab.label}</span>
              </button>
            ))}
          </div>
        )}
      <div
        className="cxr-manager-content-panel"
        id={panelId}
        role={activeTab === undefined ? undefined : 'tabpanel'}
        aria-labelledby={activeTab === undefined ? undefined : `${panelId}-${activeTab.id}`}
      >
        {state === 'loading'
          ? (
            <EmptyState
              icon="routes"
              family="routes"
              presentation="compact"
              state="loading"
              title={managerCopy(locale, 'manager.content.loading')}
            />
          )
          : null}
        {state === 'error'
          ? (
            <EmptyState
              icon="routes"
              family="routes"
              presentation="compact"
              state="error"
              title={managerCopy(locale, 'manager.content.failed')}
            />
          )
          : null}
        <div
          ref={seat}
          className="cxr-manager-content-seat"
          data-cordisx-manager-content-seat="true"
          hidden={state === 'error'}
        />
      </div>
    </section>
  )
}
