declare const __CORDISX_STANDALONE_EXTERNAL_STYLES__: boolean | undefined

export const PLUGIN_CONSOLE_REACT_STYLES = typeof __CORDISX_STANDALONE_EXTERNAL_STYLES__ !== 'undefined'
    && __CORDISX_STANDALONE_EXTERNAL_STYLES__
  ? ''
  : String.raw`
  .cxm-console-panel { display: grid; min-height: 0; flex: 1; grid-template-rows: auto minmax(0,1fr); gap: 0; overflow: hidden; }
  .cxm-console-controls { display: grid; min-width: 0; grid-template-columns: minmax(12rem,1fr) auto auto; align-items: center; gap: 6px; margin: 0; padding: 0; }
  /* Expand the whole controls grid, never its search cell into adjacent buttons.
     The workspace keeps its own overflow owner and aligned body origin. */
  .cxr-root[data-manager-surface="pane"] .cxr-page:has(> .cxm-console-panel),
  .cxr-root[data-manager-surface="pane"] .cxm-console-panel { overflow: visible; }
  .cxm-console-controls { margin-inline: calc(-1 * var(--cx-search-outset, 0px)); }
  .cxm-console-filters { display: flex; min-width: 0; align-items: center; gap: 5px; }
  .cxr-ui-filter-control { --cx-filter-control-height: 30px; --cx-filter-control-gap: 6px; --cx-filter-control-radius: 7px; }
  .cxh-select-field { display: block; width: 6.75rem; min-width: 0; height: var(--cx-filter-control-height); color: var(--cx-muted,#aeb5c3); }
  .cxh-select-field.cxm-console-source { width: 8rem; }
  .cxh-select-field .t-select, .cxh-select-field .t-input__wrap, .cxh-select-field .t-input { width: 100%; height: var(--cx-filter-control-height); }
  .cxh-select-field .t-input { box-sizing: border-box; border-color: var(--cx-border,#353a42); border-radius: var(--cx-filter-control-radius); background: var(--cx-surface-raised,#20242b); color: var(--cx-text,#d8dce3); }
  .cxh-select-field .t-input__inner { min-width: 0; font: 11px ui-monospace, SFMono-Regular, Menlo, monospace; }
  .cxh-select-field .t-input__prefix, .cxh-select-field .t-input__suffix { color: var(--cx-muted,#aeb5c3); }
  .cxm-console-action-toolbar { position: relative; display: flex; align-items: center; }
  .cxh-more-menu { position: relative; display: inline-flex; }
  .cxh-more-menu-popup { position: absolute; top: calc(100% + 5px); right: 0; z-index: 4; display: grid; min-width: 180px; padding: 4px; border: 1px solid var(--cx-border); border-radius: 8px; background: var(--cx-surface-raised); box-shadow: 0 12px 30px var(--cx-shadow); }
  .cxh-more-menu-popup button { display: flex; align-items: center; gap: 8px; min-height: 30px; border: 0; border-radius: 6px; padding: 5px 8px; background: transparent; color: var(--cx-text); cursor: pointer; text-align: left; font: 11px/1.3 system-ui, sans-serif; }
  .cxh-more-menu-popup button:hover:not(:disabled), .cxh-more-menu-popup button:focus-visible { background: var(--cx-hover); }
  .cxh-more-menu-popup button:disabled { opacity: .4; cursor: default; }
  .cxm-console-workspace { display: grid; min-width: 0; min-height: 0; grid-template-columns: minmax(0,1fr) auto; margin-top: 5px; gap: 6px; overflow: hidden; }
  .cxm-console-body { min-width: 0; min-height: 0; overflow: hidden; }
  .cxm-console-frame { width: 100%; height: 100%; min-height: 0; overflow: auto; overscroll-behavior: contain; scrollbar-gutter: stable; }
  .cxm-console-row { display: flex; width: 100%; min-height: 23px; align-items: flex-start; border: 0; border-bottom: 1px solid rgba(255,255,255,.06); padding: 3px 10px; background: transparent; color: #cad0da; cursor: default; text-align: left; font: 11px/16px ui-monospace, SFMono-Regular, Menlo, monospace; }
  .cxm-console-row:hover, .cxm-console-row[aria-selected="true"] { background: rgba(199,204,212,.08); }
  .cxm-console-row[data-method="warn"] { color: #f6d98b; }
  .cxm-console-row[data-method="error"] { color: #f2a5ad; }
  .cxm-console-inspector { font-size: 11px; }
  @media (max-width: 900px) {
    .cxm-console-controls { grid-template-columns: minmax(0,1fr) auto; }
    .cxm-console-filters { grid-column: 1 / -1; grid-row: 2; flex-wrap: wrap; }
    .cxm-console-action-toolbar { grid-column: 2; grid-row: 1; }
  }
`
