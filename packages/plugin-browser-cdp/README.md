# `@cordisx/plugin-browser-cdp`

Standalone CordisX CDP Browser Control & Review Annotation plugin.

## Key Capabilities

- **No `iframe` — Uniform CDP**: Streams and inspects both local and remote Chrome / Chromium / Edge / Brave / Arc instances through Chrome DevTools Protocol over authenticated CordisX Host HTTP + WebSocket proxies. Raw CDP ports are never exposed to the browser frontend.
- **All 3 Chrome CDP Connection Modes**:
  1. **Auto-discover running Chrome (`auto-discover`)**: Scans macOS and Linux user-data directories for Chrome 136+ `DevToolsActivePort` (enabled via `chrome://inspect/#remote-debugging`) and probes configured local ports — zero browser restart required.
  2. **Manual / Remote CDP Endpoint (`manual-cdp`)**: Connects to an explicit local/LAN CDP endpoint or remote Mesh node browser endpoint.
  3. **Managed Launch (`managed-launch`)**: Launches isolated Chrome/Chromium processes (`--remote-debugging-port=0`, isolated `--user-data-dir`, configurable `--profile-directory`, `headless`, proxy & `NO_PROXY`, viewport, sanitized extra args, env, custom `executablePath`, and optional OS user identity `runAsUser`) with strict RBAC protection.
- **Review & DOM/Region Commenting + Light Interaction**:
  - **评论批注 (Review & Comment)** mode: DOM hover inspection (`DOM.getNodeForLocation`, `DOM.getBoxModel`, `DOM.describeNode`, `CSS.getComputedStyleForNode`) and drag-region selection opening a **native local React comment popover** (100% native Chinese IME) that submits structured `{ selector, domSnippet, computedStyles, bounds, sourceUrl, screenshotDataUrl, comment }` into Conversations' `cordisx.conversation-pane/v1` `submitReviewComment` bridge.
  - **轻操作 (Light Interact)** mode: Click, scroll, hover, back/forward/reload, URL navigation, tab switching, navigation keys, and simple `Input.insertText`.
- **Abstract Mesh Browser Device Nodes**: Projects every connected or launched CDP browser as an abstract Mesh device (`kind: 'browser'`, `deviceClass: 'abstract'`, `carrier: 'cdp'`, `parentNodeId`) with fail-closed access-level governance.
- **RBAC Enforcement**: Gates every route and privileged launch option (`runAsUser`, custom `executablePath`, privileged flags) behind `browser.view`, `browser.comment`, `browser.interact`, `browser.manage-profiles`, and `browser.launch-privileged` / `host.browser.launch-privileged` / `host.settings.platform`.

## License

AGPL-3.0-or-later with the CordisX Independent Plugin Exception.
