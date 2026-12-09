export const AGY_INJECTED_DOCK_CSS = `
  .cx-agy-dock {
    --cx-surface: rgba(255, 255, 255, 0.94);
    --cx-surface-elevated: #ffffff;
    --cx-surface-hover: #f1f5f9;
    --cx-surface-active: #eef2ff;
    --cx-fg: #0f172a;
    --cx-fg-muted: #64748b;
    --cx-border: rgba(15, 23, 42, 0.14);
    --cx-accent: #4f46e5;
    --cx-shadow: 0 8px 24px rgba(15, 23, 42, 0.14);
    position: fixed;
    left: 12px;
    bottom: 12px;
    z-index: 2147482900;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    font-size: 12px;
    line-height: 1.35;
    color: var(--cx-fg);
    -webkit-app-region: no-drag;
    user-select: none;
  }
  .cx-agy-dock[data-modal-open="true"] {
    display: none;
  }
  .cx-agy-dock[data-cx-theme="dark"],
  .cx-agy-modal-backdrop[data-cx-theme="dark"] {
    --cx-surface: rgba(24, 24, 29, 0.94);
    --cx-surface-elevated: #1c1c22;
    --cx-surface-hover: #272730;
    --cx-surface-active: rgba(99, 102, 241, 0.2);
    --cx-fg: #f8fafc;
    --cx-fg-muted: #94a3b8;
    --cx-border: rgba(255, 255, 255, 0.14);
    --cx-accent: #818cf8;
    --cx-shadow: 0 12px 32px rgba(0, 0, 0, 0.48);
  }
  .cx-agy-modal-backdrop {
    --cx-surface: rgba(255, 255, 255, 0.96);
    --cx-surface-elevated: #ffffff;
    --cx-surface-hover: #f1f5f9;
    --cx-fg: #0f172a;
    --cx-fg-muted: #64748b;
    --cx-border: rgba(15, 23, 42, 0.14);
    --cx-accent: #4f46e5;
    position: fixed;
    inset: 0;
    z-index: 2147483000;
    display: none;
    align-items: center;
    justify-content: center;
    background: rgba(9, 11, 17, 0.52);
    backdrop-filter: blur(2px);
    -webkit-app-region: no-drag;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  .cx-agy-modal-backdrop[data-open="true"] {
    display: flex;
  }
  .cx-agy-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    height: 30px;
    padding: 0 9px;
    border-radius: 999px;
    border: 1px solid var(--cx-border);
    background: var(--cx-surface);
    color: var(--cx-fg);
    box-shadow: var(--cx-shadow);
    cursor: pointer;
    font-family: inherit;
    font-size: 12px;
    font-weight: 500;
    backdrop-filter: blur(10px);
    transition: background-color 120ms ease, border-color 120ms ease;
  }
  @media (prefers-reduced-motion: reduce) {
    .cx-agy-btn { transition: none; }
  }
  .cx-agy-btn:hover {
    background: var(--cx-surface-hover);
  }
  .cx-agy-btn:focus-visible,
  .cx-agy-search:focus-visible,
  .cx-agy-row:focus-visible,
  .cx-agy-modal-action:focus-visible {
    outline: 2px solid var(--cx-accent);
    outline-offset: 1px;
  }
  .cx-agy-launcher-btn {
    width: 30px;
    padding: 0;
  }
  .cx-agy-icon {
    width: 16px;
    height: 16px;
    object-fit: contain;
    flex-shrink: 0;
    display: block;
  }
  .cx-agy-pill-text {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    max-width: 260px;
    overflow: hidden;
    white-space: nowrap;
  }
  .cx-agy-pill-service {
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .cx-agy-pill-sep {
    color: var(--cx-fg-muted);
  }
  .cx-agy-pill-model {
    color: var(--cx-fg-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 130px;
  }
  .cx-agy-popover {
    position: absolute;
    left: 0;
    bottom: 38px;
    width: 480px;
    max-width: calc(100vw - 24px);
    height: 330px;
    max-height: calc(100vh - 72px);
    display: none;
    flex-direction: row;
    background: var(--cx-surface-elevated);
    color: var(--cx-fg);
    border: 1px solid var(--cx-border);
    border-radius: 12px;
    box-shadow: var(--cx-shadow);
    overflow: hidden;
  }
  .cx-agy-popover[data-open="true"] {
    display: flex;
  }
  .cx-agy-col-services {
    width: 195px;
    flex-shrink: 0;
    border-right: 1px solid var(--cx-border);
    overflow-y: auto;
    padding: 6px;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .cx-agy-col-models {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .cx-agy-search-box {
    padding: 7px 8px;
    border-bottom: 1px solid var(--cx-border);
  }
  .cx-agy-search {
    width: 100%;
    border: 1px solid var(--cx-border);
    border-radius: 7px;
    background: transparent;
    color: var(--cx-fg);
    padding: 5px 8px;
    font-family: inherit;
    font-size: 12px;
    outline: none;
  }
  .cx-agy-models-list {
    flex: 1 1 auto;
    overflow-y: auto;
    padding: 6px;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .cx-agy-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 7px;
    width: 100%;
    padding: 6px 8px;
    border: 0;
    border-radius: 7px;
    background: transparent;
    color: var(--cx-fg);
    font-family: inherit;
    font-size: 12px;
    text-align: left;
    cursor: pointer;
  }
  .cx-agy-row:hover {
    background: var(--cx-surface-hover);
  }
  .cx-agy-row[data-selected="true"] {
    background: var(--cx-surface-active);
    font-weight: 600;
  }
  .cx-agy-row-main {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
    overflow: hidden;
  }
  .cx-agy-row-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cx-agy-count {
    font-size: 11px;
    color: var(--cx-fg-muted);
    flex-shrink: 0;
  }
  .cx-agy-modal-dialog {
    position: relative;
    width: min(1380px, calc(100vw - 48px));
    height: min(900px, calc(100vh - 48px));
    display: flex;
    flex-direction: column;
    background: var(--cx-surface-elevated);
    color: var(--cx-fg);
    border: 1px solid var(--cx-border);
    border-radius: 14px;
    box-shadow: 0 24px 64px rgba(0, 0, 0, 0.36);
    overflow: hidden;
  }
  .cx-agy-modal-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 7px 12px;
    border-bottom: 1px solid var(--cx-border);
    background: var(--cx-surface);
    flex-shrink: 0;
  }
  .cx-agy-modal-title {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    font-size: 13px;
    font-weight: 600;
  }
  .cx-agy-modal-actions {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .cx-agy-modal-action {
    border: 1px solid var(--cx-border);
    background: transparent;
    color: var(--cx-fg);
    border-radius: 7px;
    padding: 3px 9px;
    font-family: inherit;
    font-size: 12px;
    cursor: pointer;
  }
  .cx-agy-modal-action:hover {
    background: var(--cx-surface-hover);
  }
  .cx-agy-modal-body {
    position: relative;
    flex: 1 1 auto;
    width: 100%;
    height: 100%;
  }
  .cx-agy-modal-frame {
    display: block;
    width: 100%;
    height: 100%;
    border: 0;
    background: var(--cx-surface-elevated);
  }
  .cx-agy-modal-fallback {
    display: none;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 10px;
    height: 100%;
    padding: 24px;
    text-align: center;
    color: var(--cx-fg-muted);
    font-size: 13px;
  }
  .cx-agy-modal-fallback[data-visible="true"] {
    display: flex;
  }
`
