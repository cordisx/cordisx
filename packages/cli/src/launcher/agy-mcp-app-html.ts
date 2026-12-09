import type { AgyGatewayPublicState } from './agy-gateway-server.js'
import { cordisxSphereIconDataUrls } from './agy-provider-catalog.js'

function bareOrigin(value: string | null | undefined): string | undefined {
  if (!value) return undefined
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    return parsed.origin
  } catch {
    return undefined
  }
}

export function buildAgyMcpCspDomains(state: AgyGatewayPublicState): {
  readonly connectDomains: readonly string[]
  readonly frameDomains: readonly string[]
  readonly resourceDomains: readonly string[]
} {
  const embedOrigin = bareOrigin(state.embedHttpOrigin)
  const webOrigin = bareOrigin(state.webOrigin)
  const gatewayOrigin = bareOrigin(state.gatewayUrl)

  const frameDomains = [...new Set([embedOrigin, webOrigin].filter((v): v is string => Boolean(v)))]
  const connectDomains = [
    ...new Set([gatewayOrigin, embedOrigin, webOrigin].filter((v): v is string => Boolean(v))),
  ]
  const resourceDomains = [...new Set([embedOrigin, webOrigin].filter((v): v is string => Boolean(v)))]
  return { connectDomains, frameDomains, resourceDomains }
}

function escapeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
}

export function renderCordisXMcpAppHtml(
  initialState: AgyGatewayPublicState,
  initialRoute = '/manager/plugins',
): string {
  const icons = cordisxSphereIconDataUrls()
  const bootstrapJson = escapeInlineJson({
    state: initialState,
    route: initialRoute.startsWith('/') ? initialRoute : `/${initialRoute}`,
    cordisxIcon: icons,
  })

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>CordisX</title>
  <style>
    :root {
      --cx-bg: var(--color-background-primary, #ffffff);
      --cx-bg-sec: var(--color-background-secondary, #f8fafc);
      --cx-bg-tert: var(--color-background-tertiary, #f1f5f9);
      --cx-fg: var(--color-text-primary, #0f172a);
      --cx-fg-sec: var(--color-text-secondary, #475569);
      --cx-border: var(--color-border-primary, #e2e8f0);
      --cx-accent: var(--color-ring-primary, #4f46e5);
      --cx-font: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
    }
    :root[data-theme="dark"] {
      --cx-bg: var(--color-background-primary, #131316);
      --cx-bg-sec: var(--color-background-secondary, #1b1b20);
      --cx-bg-tert: var(--color-background-tertiary, #25252c);
      --cx-fg: var(--color-text-primary, #f8fafc);
      --cx-fg-sec: var(--color-text-secondary, #94a3b8);
      --cx-border: var(--color-border-primary, #2e2e38);
      --cx-accent: var(--color-ring-primary, #818cf8);
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: var(--cx-bg);
      color: var(--cx-fg);
      font-family: var(--cx-font);
      font-size: 13px;
    }
    .cx-shell {
      display: flex;
      flex-direction: column;
      width: 100%;
      height: 100%;
    }
    .cx-toolbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 6px 10px;
      background: var(--cx-bg-sec);
      border-bottom: 1px solid var(--cx-border);
      flex-shrink: 0;
      flex-wrap: wrap;
    }
    .cx-brand {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-weight: 600;
      font-size: 13px;
      white-space: nowrap;
    }
    .cx-brand img, .cx-prov-icon {
      width: 16px;
      height: 16px;
      object-fit: contain;
      flex-shrink: 0;
    }
    .cx-switcher {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      flex: 1 1 auto;
      min-width: 0;
    }
    .cx-select-wrap {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      background: var(--cx-bg);
      border: 1px solid var(--cx-border);
      border-radius: 7px;
      padding: 3px 8px;
      max-width: 260px;
    }
    .cx-select {
      appearance: none;
      border: none;
      background: transparent;
      color: var(--cx-fg);
      font-family: inherit;
      font-size: 12px;
      font-weight: 500;
      outline: none;
      cursor: pointer;
      max-width: 210px;
      text-overflow: ellipsis;
    }
    .cx-actions {
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .cx-btn {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      border: 1px solid var(--cx-border);
      background: var(--cx-bg);
      color: var(--cx-fg);
      border-radius: 7px;
      padding: 4px 9px;
      font-family: inherit;
      font-size: 12px;
      cursor: pointer;
      white-space: nowrap;
    }
    .cx-btn:hover {
      background: var(--cx-bg-tert);
    }
    .cx-status-pill {
      font-size: 11px;
      color: var(--cx-fg-sec);
      padding: 2px 6px;
      border-radius: 999px;
      background: var(--cx-bg-tert);
      white-space: nowrap;
    }
    .cx-stage {
      position: relative;
      flex: 1 1 auto;
      width: 100%;
      height: 100%;
      min-height: 360px;
      background: var(--cx-bg);
    }
    .cx-frame {
      display: block;
      border: 0;
      width: 100%;
      height: 100%;
      background: var(--cx-bg);
    }
    .cx-fallback {
      display: none;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 10px;
      padding: 32px;
      height: 100%;
      text-align: center;
      color: var(--cx-fg-sec);
    }
    .cx-fallback.visible {
      display: flex;
    }
  </style>
</head>
<body>
  <div class="cx-shell" data-cordisx-mcp-app="true">
    <header class="cx-toolbar">
      <div class="cx-brand">
        <img id="cx-logo" alt="" />
        <span>CordisX</span>
        <span class="cx-status-pill" id="cx-route-badge" title="Select cordisx/active in Antigravity to hot-switch live">cordisx/active</span>
      </div>
      <div class="cx-switcher">
        <label class="cx-select-wrap" title="模型服务 (Model Service)">
          <img id="cx-active-prov-icon" class="cx-prov-icon" alt="" />
          <select id="cx-service-select" class="cx-select" aria-label="Model Service"></select>
        </label>
        <label class="cx-select-wrap" title="模型 (Model)">
          <select id="cx-model-select" class="cx-select" aria-label="Model"></select>
        </label>
      </div>
      <div class="cx-actions">
        <button type="button" class="cx-btn" id="cx-refresh-btn" title="刷新状态">刷新</button>
        <button type="button" class="cx-btn" id="cx-open-ext-btn" title="在浏览器中打开 CordisX Web">在浏览器中打开</button>
      </div>
    </header>
    <main class="cx-stage">
      <iframe
        id="cx-manager-frame"
        class="cx-frame"
        title="CordisX Web Manager"
        allow="clipboard-read; clipboard-write; fullscreen"
      ></iframe>
      <div id="cx-fallback" class="cx-fallback">
        <div>CordisX Web 管理面板暂不可达，请确认后台服务已就绪。</div>
        <div id="cx-fallback-url" style="font-family: monospace; font-size: 12px;"></div>
        <div style="display:flex;gap:8px;">
          <button type="button" class="cx-btn" id="cx-retry-btn">重试加载</button>
          <button type="button" class="cx-btn" id="cx-fallback-ext-btn">在浏览器中打开</button>
        </div>
      </div>
    </main>
  </div>
  <script id="cx-bootstrap" type="application/json">${bootstrapJson}</script>
  <script>
    (() => {
      'use strict';
      const bootstrap = JSON.parse(document.getElementById('cx-bootstrap').textContent || '{}');
      let currentState = bootstrap.state || null;
      let currentRoute = bootstrap.route || '/manager/plugins';
      let currentTheme = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
      let rpcSeq = 1;
      const pendingRpc = new Map();

      const logoEl = document.getElementById('cx-logo');
      const provIconEl = document.getElementById('cx-active-prov-icon');
      const serviceSelect = document.getElementById('cx-service-select');
      const modelSelect = document.getElementById('cx-model-select');
      const badgeEl = document.getElementById('cx-route-badge');
      const frameEl = document.getElementById('cx-manager-frame');
      const fallbackEl = document.getElementById('cx-fallback');
      const fallbackUrlEl = document.getElementById('cx-fallback-url');

      function applyTheme(theme, variables) {
        if (theme === 'dark' || theme === 'light') {
          currentTheme = theme;
          document.documentElement.dataset.theme = theme;
        }
        if (variables && typeof variables === 'object') {
          for (const [k, v] of Object.entries(variables)) {
            if (typeof k === 'string' && k.startsWith('--') && typeof v === 'string') {
              document.documentElement.style.setProperty(k, v);
            }
          }
        }
        if (bootstrap.cordisxIcon) {
          logoEl.src = currentTheme === 'dark' ? bootstrap.cordisxIcon.dark : bootstrap.cordisxIcon.light;
        }
        updateProviderIcon();
      }

      function updateProviderIcon() {
        if (!currentState || !Array.isArray(currentState.services)) return;
        const selectedSvc = currentState.services.find(s => s.id === serviceSelect.value) || currentState.services[0];
        if (!selectedSvc) {
          provIconEl.style.display = 'none';
          return;
        }
        provIconEl.style.display = 'block';
        provIconEl.src = currentTheme === 'dark'
          ? (selectedSvc.darkIconDataUrl || selectedSvc.iconDataUrl)
          : selectedSvc.iconDataUrl;
      }

      function renderControls(nextState) {
        if (!nextState) return;
        // Tool results omit the embed capability; keep the one delivered with this resource.
        const state = nextState.embedToken || !currentState || !currentState.embedToken
          ? nextState
          : Object.assign({}, nextState, {
            embedToken: currentState.embedToken,
            embedHttpOrigin: nextState.embedHttpOrigin || currentState.embedHttpOrigin,
          });
        currentState = state;
        const services = Array.isArray(state.services) ? state.services : [];
        serviceSelect.innerHTML = '';
        if (services.length === 0) {
          const opt = document.createElement('option');
          opt.value = '';
          opt.textContent = '暂无可用模型服务';
          serviceSelect.appendChild(opt);
          modelSelect.innerHTML = '';
          provIconEl.style.display = 'none';
        } else {
          for (const svc of services) {
            const opt = document.createElement('option');
            opt.value = svc.id;
            opt.textContent = svc.displayName;
            serviceSelect.appendChild(opt);
          }
          const activeSvcId = state.active?.serviceId || services[0].id;
          serviceSelect.value = services.some(s => s.id === activeSvcId) ? activeSvcId : services[0].id;
          populateModels(serviceSelect.value, state.active?.modelId);
        }
        if (state.active) {
          badgeEl.textContent = state.active.serviceLabel + ' · ' + state.active.modelLabel;
        }
        updateFrame(false);
      }

      function populateModels(serviceId, preferredModelId) {
        const services = Array.isArray(currentState?.services) ? currentState.services : [];
        const svc = services.find(s => s.id === serviceId);
        modelSelect.innerHTML = '';
        if (!svc || !Array.isArray(svc.models)) return;
        for (const m of svc.models) {
          const opt = document.createElement('option');
          opt.value = m.id;
          opt.textContent = m.label || m.id;
          modelSelect.appendChild(opt);
        }
        const target = preferredModelId && svc.models.some(m => m.id === preferredModelId)
          ? preferredModelId
          : svc.defaultModelId || (svc.models[0] && svc.models[0].id) || '';
        if (target) modelSelect.value = target;
        updateProviderIcon();
      }

      function targetFrameUrl() {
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

      function updateFrame(forceReload) {
        const url = targetFrameUrl();
        const displayUrl = currentState?.webOrigin || url;
        fallbackUrlEl.textContent = displayUrl ? ('Web 地址: ' + displayUrl) : '';
        if (!url) {
          frameEl.style.display = 'none';
          fallbackEl.classList.add('visible');
          return;
        }
        fallbackEl.classList.remove('visible');
        frameEl.style.display = 'block';
        if (forceReload || frameEl.dataset.loadedUrl !== url) {
          frameEl.dataset.loadedUrl = url;
          frameEl.src = url;
        }
      }

      function sendRpc(method, params) {
        const id = 'cx_' + (rpcSeq++);
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            pendingRpc.delete(id);
            reject(new Error('RPC timeout: ' + method));
          }, 8000);
          pendingRpc.set(id, {
            resolve: (v) => { clearTimeout(timer); resolve(v); },
            reject: (e) => { clearTimeout(timer); reject(e); },
          });
          window.parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
        });
      }

      function sendNotification(method, params) {
        window.parent.postMessage({ jsonrpc: '2.0', method, params }, '*');
      }

      async function callServerTool(name, args) {
        const res = await sendRpc('tools/call', { name, arguments: args || {} });
        if (res && res.structuredContent && res.structuredContent.state) {
          renderControls(res.structuredContent.state);
        }
        return res;
      }

      serviceSelect.addEventListener('change', () => {
        const svcId = serviceSelect.value;
        populateModels(svcId);
        if (svcId && modelSelect.value) {
          void callServerTool('agy_set_provider', { serviceId: svcId, modelId: modelSelect.value }).catch(() => {});
        }
      });

      modelSelect.addEventListener('change', () => {
        if (serviceSelect.value && modelSelect.value) {
          void callServerTool('agy_set_provider', { serviceId: serviceSelect.value, modelId: modelSelect.value }).catch(() => {});
        }
      });

      document.getElementById('cx-refresh-btn').addEventListener('click', () => {
        void callServerTool('agy_get_provider', {}).catch(() => {});
        updateFrame(true);
      });

      document.getElementById('cx-retry-btn').addEventListener('click', () => {
        void callServerTool('agy_get_provider', {}).catch(() => {});
        updateFrame(true);
      });

      function openExternalWeb() {
        const url = (currentState && currentState.webOrigin)
          ? currentState.webOrigin.replace(/\\/$/, '') + currentRoute
          : targetFrameUrl();
        if (!url) return;
        sendRpc('ui/open-link', { url }).catch(() => {
          window.open(url, '_blank', 'noopener,noreferrer');
        });
      }
      document.getElementById('cx-open-ext-btn').addEventListener('click', openExternalWeb);
      document.getElementById('cx-fallback-ext-btn').addEventListener('click', openExternalWeb);

      window.addEventListener('message', (event) => {
        const msg = event.data;
        if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;
        if (msg.id !== undefined && pendingRpc.has(String(msg.id))) {
          const entry = pendingRpc.get(String(msg.id));
          pendingRpc.delete(String(msg.id));
          if (msg.error) entry.reject(new Error(msg.error.message || 'RPC error'));
          else entry.resolve(msg.result);
          return;
        }
        if (msg.method === 'ping' && msg.id !== undefined) {
          window.parent.postMessage({ jsonrpc: '2.0', id: msg.id, result: {} }, '*');
          return;
        }
        if (msg.method === 'ui/notifications/host-context-changed') {
          const ctx = msg.params || {};
          applyTheme(ctx.theme, ctx.styles && ctx.styles.variables);
          return;
        }
        if (msg.method === 'ui/notifications/tool-input') {
          const args = (msg.params && msg.params.arguments) || {};
          if (typeof args.route === 'string' && args.route.startsWith('/')) {
            currentRoute = args.route;
            updateFrame(false);
          }
          return;
        }
        if (msg.method === 'ui/notifications/tool-result') {
          const sc = msg.params && msg.params.structuredContent;
          if (sc && typeof sc.route === 'string' && sc.route.startsWith('/')) {
            currentRoute = sc.route;
          }
          if (sc && sc.state) {
            renderControls(sc.state);
          }
        }
      });

      applyTheme(currentTheme);
      renderControls(currentState);

      if (window.parent && window.parent !== window) {
        sendRpc('ui/initialize', {
          protocolVersion: '2025-03-26',
          appInfo: { name: 'CordisX', version: '1.0.0' },
          appCapabilities: {},
        }).then((initRes) => {
          const ctx = initRes && initRes.hostContext;
          if (ctx) applyTheme(ctx.theme, ctx.styles && ctx.styles.variables);
          sendNotification('ui/notifications/initialized', {});
        }).catch(() => {});
      }
    })();
  </script>
</body>
</html>`
}
