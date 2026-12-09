# Managed Antigravity Desktop (`agy`)

This guide covers managed Antigravity Desktop (`Antigravity.app`) profiles under
CordisX: profile lifecycle management, the local multi-provider HTTPS gateway
with live hot-switching, and in-app CordisX Web Manager access via both the
native MCP App (`cordisx-agy-mcp`) and Electron CDP injection.

For terminal CLI launches (`cordisx cli agy` and `cordisx start --mode cli agy`),
see [Use native runtimes with CordisX model services](terminal-model-services.md).

## Requirements and compatibility

- **Antigravity App**: version `2.15.0` or newer with an audited login-shell
  environment capture contract (`2.36.0` through `2.38.0` audited).
- **Administrator gateway policy**: if an enterprise or administrator policy
  pins `enterprise.llmGatewayUrl` in Antigravity settings, CordisX respects that
  policy and refuses to override it.
- **Zero global mutation**: CordisX never modifies the installed
  `Antigravity.app` bundle, never installs certificates into the macOS or OS
  system keychain, and never overwrites user-authored `~/.antigravity/settings.json`.

## Managed profile lifecycle

Launch, inspect, restart, or stop an owned Antigravity Desktop profile:

```sh
cordisx start agy
cordisx start agy default --service aiden --model gpt-5.4
cordisx start agy work --data host-isolated --debug-port 9333
cordisx status agy --json
cordisx restart agy default
cordisx stop agy default
```

- **Paired `service-owner`**: `cordisx start agy [profile]` pairs with the live
  CordisX background `service-owner` (starting it automatically when needed) so
  plugin-managed model services (`aiden`, `fm-aiden`, `fm-doubao`, `fm-ark`,
  etc.) and the live CordisX Web Manager (`webOrigin`) remain available.
- **Data modes**:
  - `--data shared` (default): reuses your existing Antigravity login, workspace
    state, and `~/.gemini` directory. If an unmanaged `Antigravity.app` is
    already running, `start` fails closed rather than interfering with it.
  - `--data host-isolated`: isolates Chromium user data and
    `ANTIGRAVITY_GEMINI_DIR` under `<CORDISX_HOME>/apps/agy/profiles/<profile>/`.
  - `--profile-dir <dir>`: specifies an explicit Chromium `--user-data-dir`.
- **Strict process ownership**: each managed profile records its supervisor and
  child `Antigravity.app` PIDs alongside exact kernel process start identities
  in `<CORDISX_HOME>/apps/agy/profiles/<profile>/lease.json`. `cordisx stop agy`
  and `cordisx restart agy` only signal processes verified against that lease
  and fail closed when an unmanaged `Antigravity.app` is running.
- **Legacy single-shot compatibility**: `cordisx run agy -s <service>` (and
  programmatic `internalAgyDesktop` callers) retain the single-service direct
  gateway launch behavior.

## Multi-provider local HTTPS gateway and live hot-switching

`Antigravity.app` accepts a single HTTPS `AGY_LLM_GATEWAY_URL` and
`AGY_LLM_GATEWAY_API_KEY` at process startup. Managed `agy` profiles solve this
by running a profile-scoped loopback HTTPS gateway (`https://127.0.0.1:<port>`):

1. **Profile-scoped TLS trust (no keychain changes)**:
   - Auto-generates an ECDSA P-256 local root CA and loopback SAN leaf
     certificate (`127.0.0.1`, `localhost`, `::1`) with `0600` permissions under
     `<CORDISX_HOME>/apps/agy/profiles/<profile>/tls/`. The CA carries critical
     `nameConstraints` limited to `localhost`, `127.0.0.1/32`, and `::1/128`, so
     it cannot vouch for any other host. Its private key is used only to sign
     the leaf and is never written to disk; both certificates are regenerated
     together on expiry.
   - Injects `AGY_LLM_GATEWAY_CA_CERT`, `SSL_CERT_FILE` (combining the system CA
     bundle with the profile CA), `NODE_EXTRA_CA_CERTS`, and loopback
     `NO_PROXY`/`no_proxy` entries into the launched `Antigravity.app` process
     and login-shell environment helper so both the Go `language_server` and
     Electron trust the loopback gateway cleanly.
   - Model routes require the per-profile gateway key. The control API
     (`/cordisx/agy/v1/*`) and Streamable HTTP MCP (`/mcp`) require the separate
     `0600` control token.
2. **Aggregated model catalog and protocol translation**:
   - Aggregates enabled services across the live `service-owner` model API,
     `config.json` `model-service` declarations, and configured Codex providers
     (`aiden`, `fm-aiden`, `fm-doubao`, `fm-ark`, `deepseek`, `opencode-go`,
     `openrouter`, etc.).
   - Publishes a bounded `AGY_LLM_GATEWAY_MODELS` picker list (`<= 40` entries,
     always placing `cordisx/active` first so large catalogs such as OpenRouter
     do not overwhelm Antigravity's flat model dropdown) while accepting and
     routing any `<serviceId>/<modelId>` request across the full catalog.
   - Translates chat, streaming SSE deltas, and function/tool calls across
     OpenAI Chat Completions (`/v1/chat/completions`), OpenAI Responses
     (`/v1/responses`), CordisX managed-service endpoints, Google Generative AI
     (`:generateContent` / `:streamGenerateContent`), and Anthropic Messages
     (`/v1/messages`).
3. **Live provider and model hot-switching**:
   - Keep `cordisx/active` selected in Antigravity (the default first model) and
     switch the active upstream provider or model at any time without restarting
     `Antigravity.app`:

```sh
cordisx agy provider list
cordisx agy provider get --json
cordisx agy provider set --service fm-ark --model glm-5.1
cordisx agy provider set --service deepseek --model deepseek-reasoner --json
```

If the managed profile is currently stopped, `cordisx agy provider set` persists
the selection (`applies: "next-launch"`) so the next `cordisx start agy` uses it
immediately.

## Accessing CordisX inside Antigravity

Managed `agy` profiles provide three ways to open CordisX and switch providers:

1. **Native MCP App (`CordisX` in Left Sidebar and Right Auxiliary Pane)**:
   - CordisX stages a managed plugin at `<geminiDir>/config/plugins/cordisx/`
     guarded by `.cordisx-managed.json` (skipping staging if an unowned directory
     already exists) backed by `cordisx agy mcp-serve --profile <profile>`
     (and Streamable HTTP `/mcp` on the local gateway).
   - Exposes `open_cordisx` (`ui://cordisx/manager.html`,
     `text/html;profile=mcp-app`) with Antigravity UI entrypoints for both the
     Left Sidebar (`global`) and Right Auxiliary Pane `+` menu (`aux_pane`),
     plus `agy_get_provider` and `agy_set_provider` MCP tools.
2. **In-app bottom-left CordisX modal and Provider/Model switcher pill (CDP)**:
   - Attaches over loopback `--remote-debugging-port` only to verified owned
     Hub page targets.
   - Renders a bottom-left **CordisX** sphere button that opens the live CordisX
     Web Manager in an in-app keep-alive modal (`Escape`, backdrop click, or `×`
     hides the modal instantly without losing state) alongside a two-level
     searchable **Provider · Model** pill displaying brand icons and friendly
     service names (`Aiden`, `字节云方舟（fakemodel）`, `豆包工作（fakemodel）`,
     `deepseek`, `OpenRouter`, `OpenCode Go`).
   - Both the modal and the MCP App frame the Web Manager through a loopback
     embed proxy. The proxy accepts only its exact `127.0.0.1:<port>` `Host`
     and a per-launch token that reaches only the owned Hub page and the MCP
     App view (never tool results or CLI output); follow-up requests must be
     same-origin. State-changing requests must carry the proxy's own `Origin`.
     Framing is limited to `agy-mcp-app:` and the owned Hub origins.
3. **Direct browser fallback**:
   - Click **在浏览器中打开** inside the modal or MCP App toolbar, or inspect
     `webOrigin` via `cordisx status agy --json` and open that loopback URL in
     any desktop browser.
