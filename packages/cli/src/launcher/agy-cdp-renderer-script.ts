import { AGY_INJECTED_DOCK_CSS } from './agy-cdp-renderer-styles.js'
import type { AgyGatewayPublicState } from './agy-gateway-server.js'
import { cordisxSphereIconDataUrls } from './agy-provider-catalog.js'

export const AGY_CDP_BINDING_NAME = '__cordisxAgyBridge'

export function buildAgyInjectedRendererScript(input: {
  readonly initialState: AgyGatewayPublicState
  readonly defaultRoute: string
}): string {
  const cordisxIcons = cordisxSphereIconDataUrls()
  const payload = JSON.stringify({
    state: input.initialState,
    defaultRoute: input.defaultRoute,
    cordisxIcons,
    bindingName: AGY_CDP_BINDING_NAME,
    cssText: AGY_INJECTED_DOCK_CSS,
  })

  return `(() => {
  'use strict';
  // Page.addScriptToEvaluateOnNewDocument also runs in subframes (including the embedded
  // Web Manager); only the owned Hub top-level document hosts the CordisX dock.
  if (window.top !== window) return { ok: false, reason: 'subframe' };
  const INIT = ${payload};
  const existing = window.__cordisxAgyDesktop;
  if (existing && typeof existing.updateState === 'function') {
    existing.updateState(INIT.state);
    return { ok: true, reused: true };
  }

  let currentState = INIT.state;
  let currentRoute = INIT.defaultRoute || '/manager/plugins';
  let modalOpen = false;
  let popoverOpen = false;
  let previewServiceId = (currentState && currentState.active && currentState.active.serviceId)
    || (currentState && currentState.services && currentState.services[0] && currentState.services[0].id)
    || '';
  let searchQuery = '';
  let frameMounted = false;
  let rpcCounter = 1;
  const pendingCalls = new Map();

  function detectTheme() {
    const html = document.documentElement;
    const attr = (
      html.getAttribute('data-theme')
      || html.getAttribute('data-color-mode')
      || html.getAttribute('data-color-scheme')
      || html.className
      || ''
    ).toLowerCase();
    if (attr.includes('dark')) return 'dark';
    if (attr.includes('light')) return 'light';
    if (document.body) {
      const bg = window.getComputedStyle(document.body).backgroundColor;
      const m = /rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)/u.exec(bg);
      if (m) {
        const lum = (Number(m[1]) * 299 + Number(m[2]) * 587 + Number(m[3]) * 114) / 1000;
        if (lum < 128) return 'dark';
        if (lum > 180) return 'light';
      }
    }
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  let styleEl = document.getElementById('cordisx-agy-desktop-styles');
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.id = 'cordisx-agy-desktop-styles';
    styleEl.textContent = INIT.cssText;
  }

  const dockEl = document.createElement('div');
  dockEl.className = 'cx-agy-dock';
  dockEl.dataset.cordisxAgyDock = 'true';

  const launcherBtn = document.createElement('button');
  launcherBtn.type = 'button';
  launcherBtn.className = 'cx-agy-btn cx-agy-launcher-btn';
  launcherBtn.dataset.cordisxAgyModalTrigger = 'true';
  launcherBtn.title = 'CordisX';
  launcherBtn.setAttribute('aria-label', 'CordisX');
  const launcherImg = document.createElement('img');
  launcherImg.className = 'cx-agy-icon';
  launcherImg.alt = '';
  launcherBtn.appendChild(launcherImg);

  const pillBtn = document.createElement('button');
  pillBtn.type = 'button';
  pillBtn.className = 'cx-agy-btn';
  pillBtn.dataset.cordisxAgyProviderPill = 'true';
  pillBtn.setAttribute('aria-haspopup', 'dialog');
  pillBtn.setAttribute('aria-expanded', 'false');
  const pillIcon = document.createElement('img');
  pillIcon.className = 'cx-agy-icon';
  pillIcon.alt = '';
  const pillText = document.createElement('span');
  pillText.className = 'cx-agy-pill-text';
  const pillServiceSpan = document.createElement('span');
  pillServiceSpan.className = 'cx-agy-pill-service';
  const pillSepSpan = document.createElement('span');
  pillSepSpan.className = 'cx-agy-pill-sep';
  pillSepSpan.textContent = '·';
  const pillModelSpan = document.createElement('span');
  pillModelSpan.className = 'cx-agy-pill-model';
  pillText.append(pillServiceSpan, pillSepSpan, pillModelSpan);
  pillBtn.append(pillIcon, pillText);

  const popoverEl = document.createElement('div');
  popoverEl.className = 'cx-agy-popover';
  popoverEl.dataset.cordisxAgySwitcherPopover = 'true';
  popoverEl.setAttribute('role', 'dialog');
  popoverEl.setAttribute('aria-label', 'CordisX Provider and Model Switcher');

  const servicesCol = document.createElement('div');
  servicesCol.className = 'cx-agy-col-services';
  const modelsCol = document.createElement('div');
  modelsCol.className = 'cx-agy-col-models';
  const searchBox = document.createElement('div');
  searchBox.className = 'cx-agy-search-box';
  const searchInput = document.createElement('input');
  searchInput.type = 'search';
  searchInput.className = 'cx-agy-search';
  searchInput.placeholder = '搜索模型...';
  searchInput.setAttribute('aria-label', '搜索模型');
  searchBox.appendChild(searchInput);
  const modelsListEl = document.createElement('div');
  modelsListEl.className = 'cx-agy-models-list';
  modelsCol.append(searchBox, modelsListEl);
  popoverEl.append(servicesCol, modelsCol);

  dockEl.append(launcherBtn, pillBtn, popoverEl);

  const modalBackdrop = document.createElement('div');
  modalBackdrop.className = 'cx-agy-modal-backdrop';
  modalBackdrop.dataset.cordisxAgyModal = 'true';
  modalBackdrop.setAttribute('role', 'dialog');
  modalBackdrop.setAttribute('aria-modal', 'true');
  modalBackdrop.setAttribute('aria-label', 'CordisX Web Manager');

  const modalDialog = document.createElement('div');
  modalDialog.className = 'cx-agy-modal-dialog';

  const modalBar = document.createElement('div');
  modalBar.className = 'cx-agy-modal-bar';
  const modalTitle = document.createElement('div');
  modalTitle.className = 'cx-agy-modal-title';
  const modalTitleIcon = document.createElement('img');
  modalTitleIcon.className = 'cx-agy-icon';
  modalTitleIcon.alt = '';
  const modalTitleLabel = document.createElement('span');
  modalTitleLabel.textContent = 'CordisX';
  modalTitle.append(modalTitleIcon, modalTitleLabel);

  const modalActions = document.createElement('div');
  modalActions.className = 'cx-agy-modal-actions';
  const openBrowserBtn = document.createElement('button');
  openBrowserBtn.type = 'button';
  openBrowserBtn.className = 'cx-agy-modal-action';
  openBrowserBtn.dataset.cordisxAgyOpenExternal = 'true';
  openBrowserBtn.textContent = '在浏览器中打开';
  const closeModalBtn = document.createElement('button');
  closeModalBtn.type = 'button';
  closeModalBtn.className = 'cx-agy-modal-action';
  closeModalBtn.dataset.cordisxAgyModalClose = 'true';
  closeModalBtn.setAttribute('aria-label', 'Close CordisX');
  closeModalBtn.textContent = '×';
  modalActions.append(openBrowserBtn, closeModalBtn);
  modalBar.append(modalTitle, modalActions);

  const modalBody = document.createElement('div');
  modalBody.className = 'cx-agy-modal-body';
  const modalFrame = document.createElement('iframe');
  modalFrame.className = 'cx-agy-modal-frame';
  modalFrame.title = 'CordisX Web Manager';
  modalFrame.allow = 'clipboard-read; clipboard-write; fullscreen';

  const modalFallback = document.createElement('div');
  modalFallback.className = 'cx-agy-modal-fallback';
  const fallbackMsg = document.createElement('div');
  fallbackMsg.textContent = 'CordisX Web 管理面板暂不可达。';
  const fallbackUrlText = document.createElement('div');
  fallbackUrlText.style.fontFamily = 'monospace';
  const retryBtn = document.createElement('button');
  retryBtn.type = 'button';
  retryBtn.className = 'cx-agy-modal-action';
  retryBtn.dataset.cordisxAgyModalRetry = 'true';
  retryBtn.textContent = '重试';
  modalFallback.append(fallbackMsg, fallbackUrlText, retryBtn);

  modalBody.append(modalFrame, modalFallback);
  modalDialog.append(modalBar, modalBody);
  modalBackdrop.appendChild(modalDialog);

  function callHostBridge(payload) {
    const fn = window[INIT.bindingName];
    if (typeof fn !== 'function') return Promise.reject(new Error('CordisX CDP bridge unavailable'));
    const id = 'agy_rpc_' + (rpcCounter++);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingCalls.delete(id);
        reject(new Error('CordisX CDP bridge timeout'));
      }, 8000);
      pendingCalls.set(id, {
        resolve: (val) => { clearTimeout(timer); resolve(val); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      fn(JSON.stringify({ ...payload, id }));
    });
  }

  function resolveEmbedUrl() {
    if (!currentState) return '';
    const route = currentRoute.startsWith('/') ? currentRoute : '/' + currentRoute;
    if (currentState.embedHttpOrigin && currentState.embedToken) {
      const target = new URL(route, currentState.embedHttpOrigin);
      target.searchParams.set('__cx_embed', currentState.embedToken);
      return target.href;
    }
    const base = currentState.webOrigin || '';
    if (!base) return '';
    return base.replace(/\\/$/, '') + route;
  }

  function resolveExternalUrl() {
    if (!currentState) return '';
    const base = currentState.webOrigin || currentState.embedHttpOrigin || '';
    if (!base) return '';
    return base.replace(/\\/$/, '') + (currentRoute.startsWith('/') ? currentRoute : '/' + currentRoute);
  }

  function ensureModalFrameLoaded(forceReload) {
    const url = resolveEmbedUrl();
    fallbackUrlText.textContent = resolveExternalUrl();
    if (!url) {
      modalFrame.style.display = 'none';
      modalFallback.dataset.visible = 'true';
      return;
    }
    modalFallback.dataset.visible = 'false';
    modalFrame.style.display = 'block';
    if (!frameMounted || forceReload || modalFrame.dataset.loadedUrl !== url) {
      frameMounted = true;
      modalFrame.dataset.loadedUrl = url;
      modalFrame.src = url;
    }
  }

  function setModalOpen(nextOpen, routeOverride) {
    if (typeof routeOverride === 'string' && routeOverride.startsWith('/')) {
      currentRoute = routeOverride;
    }
    modalOpen = Boolean(nextOpen);
    if (modalOpen) {
      setPopoverOpen(false);
      ensureModalFrameLoaded(false);
    }
    dockEl.dataset.modalOpen = modalOpen ? 'true' : 'false';
    modalBackdrop.dataset.open = modalOpen ? 'true' : 'false';
  }

  function setPopoverOpen(nextOpen) {
    popoverOpen = Boolean(nextOpen);
    pillBtn.setAttribute('aria-expanded', popoverOpen ? 'true' : 'false');
    popoverEl.dataset.open = popoverOpen ? 'true' : 'false';
    if (popoverOpen) {
      previewServiceId = (currentState && currentState.active && currentState.active.serviceId)
        || (currentState && currentState.services && currentState.services[0] && currentState.services[0].id)
        || '';
      searchQuery = '';
      searchInput.value = '';
      renderPopover();
    }
  }

  function iconForService(svc, theme) {
    if (!svc) return theme === 'dark' ? INIT.cordisxIcons.dark : INIT.cordisxIcons.light;
    return theme === 'dark' ? (svc.darkIconDataUrl || svc.iconDataUrl) : svc.iconDataUrl;
  }

  function renderPill() {
    const theme = detectTheme();
    dockEl.dataset.cxTheme = theme;
    modalBackdrop.dataset.cxTheme = theme;
    const cordisxSrc = theme === 'dark' ? INIT.cordisxIcons.dark : INIT.cordisxIcons.light;
    launcherImg.src = cordisxSrc;
    modalTitleIcon.src = cordisxSrc;

    const active = currentState && currentState.active;
    if (!active) {
      pillIcon.src = cordisxSrc;
      pillIcon.dataset.brand = 'cordisx';
      pillServiceSpan.textContent = '选择模型服务';
      pillSepSpan.style.display = 'none';
      pillModelSpan.textContent = '';
      return;
    }
    pillIcon.src = theme === 'dark' ? (active.darkIconDataUrl || active.iconDataUrl) : active.iconDataUrl;
    pillIcon.dataset.brand = active.brand || 'generic';
    pillServiceSpan.textContent = active.serviceLabel || active.serviceId;
    pillSepSpan.style.display = 'inline';
    pillModelSpan.textContent = active.modelLabel || active.modelId;
    pillBtn.title = (active.serviceLabel || active.serviceId) + ' / ' + (active.modelLabel || active.modelId);
  }

  function renderPopover() {
    const theme = detectTheme();
    const services = (currentState && Array.isArray(currentState.services)) ? currentState.services : [];
    servicesCol.innerHTML = '';
    modelsListEl.innerHTML = '';

    if (services.length === 0) {
      const empty = document.createElement('div');
      empty.style.padding = '12px';
      empty.style.color = 'var(--cx-fg-muted)';
      empty.textContent = '暂无可用模型服务';
      modelsListEl.appendChild(empty);
      return;
    }

    if (!services.some(s => s.id === previewServiceId)) {
      previewServiceId = (currentState.active && currentState.active.serviceId) || services[0].id;
    }

    for (const svc of services) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cx-agy-row';
      btn.dataset.cordisxAgyServiceOption = svc.id;
      btn.dataset.selected = svc.id === previewServiceId ? 'true' : 'false';

      const main = document.createElement('span');
      main.className = 'cx-agy-row-main';
      const img = document.createElement('img');
      img.className = 'cx-agy-icon';
      img.src = iconForService(svc, theme);
      img.dataset.brand = svc.brand || 'generic';
      img.alt = '';
      const label = document.createElement('span');
      label.className = 'cx-agy-row-label';
      label.textContent = svc.displayName;
      main.append(img, label);

      const count = document.createElement('span');
      count.className = 'cx-agy-count';
      count.textContent = String(Array.isArray(svc.models) ? svc.models.length : 0);

      btn.append(main, count);
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        previewServiceId = svc.id;
        renderPopover();
      });
      servicesCol.appendChild(btn);
    }

    const selectedService = services.find(s => s.id === previewServiceId) || services[0];
    const query = searchQuery.trim().toLowerCase();
    const models = (selectedService.models || []).filter(m =>
      !query || m.label.toLowerCase().includes(query) || m.id.toLowerCase().includes(query)
    );

    for (const model of models) {
      const isCurrent = Boolean(
        currentState.active
        && currentState.active.serviceId === selectedService.id
        && currentState.active.modelId === model.id
      );
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'cx-agy-row';
      row.dataset.cordisxAgyModelOption = model.id;
      row.dataset.cordisxAgyModelService = selectedService.id;
      row.dataset.selected = isCurrent ? 'true' : 'false';

      const label = document.createElement('span');
      label.className = 'cx-agy-row-label';
      label.textContent = model.label || model.id;
      label.title = model.id;

      const mark = document.createElement('span');
      mark.className = 'cx-agy-count';
      mark.textContent = isCurrent ? '✓' : '';
      row.append(label, mark);
      row.addEventListener('click', (e) => {
        e.stopPropagation();
        void callHostBridge({
          action: 'set-provider',
          serviceId: selectedService.id,
          modelId: model.id,
        }).then((nextState) => {
          if (nextState) updateState(nextState);
          setPopoverOpen(false);
        }).catch(() => {});
      });
      modelsListEl.appendChild(row);
    }
  }

  launcherBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    setModalOpen(!modalOpen);
  });

  pillBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    setPopoverOpen(!popoverOpen);
  });

  popoverEl.addEventListener('click', (e) => e.stopPropagation());
  searchInput.addEventListener('input', () => {
    searchQuery = searchInput.value || '';
    renderPopover();
  });

  closeModalBtn.addEventListener('click', () => setModalOpen(false));
  modalBackdrop.addEventListener('click', (e) => {
    if (e.target === modalBackdrop) setModalOpen(false);
  });
  retryBtn.addEventListener('click', () => ensureModalFrameLoaded(true));
  openBrowserBtn.addEventListener('click', () => {
    const ext = resolveExternalUrl();
    if (!ext) return;
    callHostBridge({ action: 'open-external', url: ext }).catch(() => {
      window.open(ext, '_blank', 'noopener,noreferrer');
    });
  });

  function onDocumentClick(e) {
    if (popoverOpen && !dockEl.contains(e.target)) {
      setPopoverOpen(false);
    }
  }
  function onDocumentKeyDown(e) {
    if (e.key === 'Escape') {
      if (popoverOpen) {
        e.stopPropagation();
        setPopoverOpen(false);
      } else if (modalOpen) {
        e.stopPropagation();
        setModalOpen(false);
      }
    }
  }
  document.addEventListener('click', onDocumentClick);
  document.addEventListener('keydown', onDocumentKeyDown);

  let reconciling = false;
  function mountIfNeeded() {
    if (reconciling) return;
    reconciling = true;
    try {
      if (document.head && !document.head.contains(styleEl)) {
        document.head.appendChild(styleEl);
      }
      if (document.body) {
        for (const stale of document.querySelectorAll('[data-cordisx-agy-dock="true"]')) {
          if (stale !== dockEl) stale.remove();
        }
        for (const stale of document.querySelectorAll('[data-cordisx-agy-modal="true"]')) {
          if (stale !== modalBackdrop) stale.remove();
        }
        if (!document.body.contains(dockEl)) document.body.appendChild(dockEl);
        if (!document.body.contains(modalBackdrop)) document.body.appendChild(modalBackdrop);
        renderPill();
      }
    } finally {
      reconciling = false;
    }
  }

  const observer = new MutationObserver(() => {
    if (
      (document.head && !document.head.contains(styleEl))
      || (document.body && (!document.body.contains(dockEl) || !document.body.contains(modalBackdrop)))
    ) {
      mountIfNeeded();
    } else {
      const theme = detectTheme();
      if (dockEl.dataset.cxTheme !== theme) renderPill();
    }
  });

  const startObserving = () => {
    mountIfNeeded();
    if (document.documentElement) {
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class', 'data-theme', 'data-color-mode', 'data-color-scheme'],
      });
    }
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startObserving, { once: true });
  } else {
    startObserving();
  }

  function updateState(nextState) {
    if (!nextState) return;
    const prevEmbed = resolveEmbedUrl();
    currentState = nextState;
    renderPill();
    if (popoverOpen) renderPopover();
    if (modalOpen && resolveEmbedUrl() !== prevEmbed) {
      ensureModalFrameLoaded(false);
    }
  }

  function resolveBridgeReply(id, ok, value, error) {
    const entry = pendingCalls.get(id);
    if (!entry) return;
    pendingCalls.delete(id);
    if (ok) entry.resolve(value);
    else entry.reject(new Error(error || 'Bridge call failed'));
  }

  function dispose() {
    observer.disconnect();
    document.removeEventListener('click', onDocumentClick);
    document.removeEventListener('keydown', onDocumentKeyDown);
    dockEl.remove();
    modalBackdrop.remove();
    styleEl.remove();
    for (const entry of pendingCalls.values()) {
      entry.reject(new Error('CordisX AGY controller disposed'));
    }
    pendingCalls.clear();
    delete window.__cordisxAgyDesktop;
  }

  window.__cordisxAgyDesktop = {
    updateState,
    openModal: (route) => setModalOpen(true, route),
    closeModal: () => setModalOpen(false),
    resolveBridgeReply,
    dispose,
  };
  return { ok: true, reused: false };
})()`
}
