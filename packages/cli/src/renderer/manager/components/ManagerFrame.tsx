import type { ReactNode, Ref } from 'react'
import { managerCopy } from '../../ui-copy.js'
import type { ManagerNavRailPosition } from '../model/ui-preferences.js'

/** The Host-owned Manager chrome, shared by the live and starting surfaces. */
export function ManagerFrame({
  standaloneMode,
  standaloneApplication = false,
  standaloneNavigationCollapsed = false,
  mobileNavOpen = false,
  onCloseMobileNav,
  navPosition = 'left',
  workspaceMode,
  open,
  surface,
  locale,
  sidebar,
  titlebar,
  header,
  children,
  frameRef,
  mainRef,
  onClose,
}: {
  readonly standaloneMode: boolean
  readonly standaloneApplication?: boolean
  readonly standaloneNavigationCollapsed?: boolean
  readonly mobileNavOpen?: boolean
  readonly onCloseMobileNav?: () => void
  readonly navPosition?: ManagerNavRailPosition
  readonly workspaceMode: boolean
  readonly open: boolean
  readonly surface: 'pane' | 'modal'
  readonly locale: string
  readonly sidebar: ReactNode
  readonly titlebar?: ReactNode
  readonly header: ReactNode
  readonly children: ReactNode
  readonly frameRef?: Ref<HTMLDivElement>
  readonly mainRef?: Ref<HTMLElement>
  readonly onClose?: () => void
}) {
  const mobileDrawerOpen = surface === 'modal' && !standaloneApplication && mobileNavOpen
  return (
    <div
      ref={frameRef}
      className={`${
        standaloneMode ? 'cxr-standalone-layer' : surface === 'pane' ? 'cxr-pane-layer' : 'cxr-backdrop'
      } cxh-tdesign-root`}
      data-cordisx-manager-pane={open && surface === 'pane' ? 'true' : undefined}
      data-cordisx-manager-modal={open && surface === 'modal' && !standaloneMode ? 'true' : undefined}
      data-cordisx-manager-workspace={workspaceMode ? 'true' : undefined}
      data-app-window-titlebar={standaloneMode && titlebar != null ? 'true' : undefined}
      aria-hidden={open ? undefined : true}
      inert={!open}
      style={open ? undefined : { display: 'none' }}
      onMouseDown={event => {
        if (!standaloneMode && surface === 'modal' && event.target === event.currentTarget) onClose?.()
      }}
    >
      {standaloneMode ? titlebar : null}
      <section
        className={surface === 'pane' ? 'cxr-pane-shell' : 'cxr-dialog'}
        data-standalone-application={surface === 'modal' && standaloneApplication ? 'true' : undefined}
        data-standalone-no-sidebar={surface === 'modal' && sidebar == null ? 'true' : undefined}
        data-standalone-nav-collapsed={surface === 'modal' && !standaloneApplication && standaloneNavigationCollapsed
          ? 'true'
          : undefined}
        data-mobile-nav-open={mobileDrawerOpen ? 'true' : undefined}
        data-nav-position={surface === 'modal' ? navPosition : undefined}
        role={surface === 'modal' && !standaloneMode ? 'dialog' : undefined}
        aria-modal={surface === 'modal' && !standaloneMode ? 'true' : undefined}
        aria-label={managerCopy(locale, 'manager.dialog')}
      >
        {surface === 'modal' && sidebar != null ? <aside className="cxr-sidebar">{sidebar}</aside> : null}
        <main
          ref={mainRef}
          className="cxr-main"
          data-cordisx-standalone-has-header={standaloneMode && surface === 'modal' && header != null
            ? 'true'
            : undefined}
          tabIndex={-1}
        >
          {surface === 'modal' ? header : null}
          {children}
          {mobileDrawerOpen && onCloseMobileNav !== undefined
            ? <div className="cxr-mobile-nav-scrim" aria-hidden="true" onClick={onCloseMobileNav} />
            : null}
        </main>
      </section>
    </div>
  )
}
