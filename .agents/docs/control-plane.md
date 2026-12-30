# Unified Agent Control Plane

The Unified Agent Control Plane ([`@cordisx/protocol/control-plane/v1`](https://github.com/cordisx/cordisx-protocol/blob/main/.agents/docs/control-plane/v1.md)) provides one symmetrical, authenticated Host interface across local HTTP/JSON+SSE and the `cordisx` CLI for managing multi-runtime agent tasks, paired SSH remote workspaces, live runtime/model catalogs, model service providers, and profile plugins.

## Control Plane versus execution transports

Standard ACP (Agent Client Protocol) defines a single-session execution pipe (`initialize`, `session/new`, `session/load`, `session/prompt`, `session/cancel`). It does not define multi-runtime fleet discovery, cross-session routing, paired remote SSH workspaces, race-free active-turn steering, idempotent operation replay, model-service verification, or plugin lifecycle control.

CordisX separates those two layers cleanly:

```mermaid
flowchart TD
  CLI["cordisx task / cordisx codex chats"] --> Loopback["Loopback Control Plane HTTP/JSON + SSE\n127.0.0.1 /control-plane/v1"]
  Auto["Local Automation & Trusted Host Tools"] --> Loopback
  Loopback --> CPS["ControlPlaneService\n(OperationLedger + Runtime Router)"]
  CPS --> Codex["Codex App Server\n(Local + Paired OpenSSH Workspaces)"]
  CPS --> FleetACP["LocalAcpProvider Fleet\n(claude-code, agy, dsh)"]
  CPS --> AidenACP["ControlPlaneAidenRuntime\n(aiden acp stdio)"]
  CPS --> Providers["ModelServiceStore\n(Provider Catalog & Probe)"]
  CPS --> Plugins["PluginManagementService\n(Profile Plugins)"]
```

- **Control Plane (`packages/cli/src/control-plane/*`)**: Owns resource identity (`taskId = <providerId>::<sessionId>`), operation idempotency (`ControlPlaneOperationLedger`), active-turn state guards, uniform SSE event projection, provider verification, and profile plugin toggles.
- **Execution transports**:
  - `codex`: Native Codex App Server JSON-RPC (`thread/start`, `thread/resume`, `turn/start`, `turn/steer`, `turn/interrupt`) locally and over Ed25519-pinned OpenSSH remote workspaces (`ServiceSshWorkspaces`).
  - `claude-code`, `agy`, `dsh`: `LocalAcpProvider` adapters managed in `ProviderFleet`.
  - `aiden`: `ControlPlaneAidenRuntime` driving `aiden acp` over `AcpTransport` (`session/new`, `session/load`, `session/prompt`, `session/cancel`, and streaming `session/update` notifications).

## Two-tier trust boundary

Earlier Host control paths required callers to supply a live Codex `source_thread`/`source_turn` or a renderer `observationId` even when the caller was the local workstation owner in a terminal. The Control Plane replaces those synthetic prerequisites with an explicit two-tier trust model:

### Tier 1: Local profile owner (`0600` bearer token on `127.0.0.1`)

When `service-owner` starts for `(appId, profileId)`, it initializes a private runtime directory:

- Directory: `<CORDISX_HOME>/run/control-plane/<appId>/<profileId>/` (`0700`, non-symlink, current-UID verified).
- Bearer secret: `access-token` (`0600`, `cpx_<64 hex chars>`), verified in constant time via `timingSafeEqual`.
- Discovery record: `server.json` (`0600`), binding `appId`, `profileId`, `configPath`, owner `pid`, `processStartedAt`, `generation`, `baseUrl` (`http://127.0.0.1:<ephemeral-port>/control-plane/v1`), and `tokenFile`.

Security invariants on the loopback listener:

1. **Loopback-only socket**: Bound strictly to `127.0.0.1` and never mounted on `publicOrigin` (`serviceManager` Web gateway).
2. **Mandatory bearer token**: Missing or mismatched `Authorization: Bearer <token>` headers fail with `401` (`code: "unauthorized"`).
3. **Browser cross-origin rejection**: Any request carrying an `Origin` header or a `Sec-Fetch-Site` header other than `none` fails before dispatch with `403` (`code: "forbidden-origin"`), preventing drive-by localhost CSRF or DNS-rebinding attacks from web pages.
4. **Live owner identity**: `discoverControlPlaneEndpoint` verifies both `pid` and `processStartedAt` before trusting `server.json`, ignoring stale endpoints after an unclean exit.
5. **Direct owner authority**: Authenticated Tier-1 callers create, send, steer, interrupt, resume, and observe tasks directly without fabricating `source_thread`, `source_turn`, or renderer `observationId` tokens.

### Tier 2: Sandboxed plugins and external messaging channels

- **Renderer plugins** never receive the owner `access-token`. They continue to call Host capabilities through `PermissionBroker` capability leases, where official CordisX plugins with verified provenance receive automatic Host capability grants and third-party plugins require explicit user approval.
- **External Channel actors** (`--context`) remain confined to their bound conversation policy. Passing `--context` to `cordisx codex chats send|steer|turn-status` is rejected (`unsupported-operation`) so untrusted remote chat participants cannot escalate to profile-owner session control.

## Resource domains and symmetrical operations

Every operation returns a versioned `control-plane/v1` envelope (`ok: true`) or `cordisx.control-plane.error/v1` (`ok: false`, structured `error.code`, `error.message`, `error.retryable`, and optional `error.operationId`).

| Domain      | RPC method         | HTTP route                                       | CLI equivalent                                                                        |
| ----------- | ------------------ | ------------------------------------------------ | ------------------------------------------------------------------------------------- |
| `runtimes`  | `runtimes.list`    | `GET /control-plane/v1/runtimes`                 | `cordisx task runtimes [--node <all\|local\|nodeId\|name>] [--json]`                  |
| `tasks`     | `tasks.list`       | `GET /control-plane/v1/tasks`                    | `cordisx task list [--node <all\|local\|nodeId\|name>] [filters] [--json]`            |
| `tasks`     | `tasks.get`        | `GET /control-plane/v1/tasks/:taskId`            | `cordisx task get <id> [--node <nodeId\|name>] [--json]`                              |
| `tasks`     | `tasks.create`     | `POST /control-plane/v1/tasks`                   | `cordisx task create [--node <nodeId\|name>] [--runtime <id>] [--message <t>]`        |
| `tasks`     | `tasks.send`       | `POST /control-plane/v1/tasks/:taskId/send`      | `cordisx task send <id> [--node <nodeId\|name>] --message <t>` / `codex chats send`   |
| `tasks`     | `tasks.steer`      | `POST /control-plane/v1/tasks/:taskId/steer`     | `cordisx task steer <id> [--node <nodeId\|name>] [--turn <id>]` / `codex chats steer` |
| `tasks`     | `tasks.interrupt`  | `POST /control-plane/v1/tasks/:taskId/interrupt` | `cordisx task interrupt <id> [--node <nodeId\|name>] [--turn <id>] [--json]`          |
| `tasks`     | `tasks.resume`     | `POST /control-plane/v1/tasks/:taskId/resume`    | `cordisx task resume <id> [--node <nodeId\|name>] [--json]`                           |
| `tasks`     | _(SSE stream)_     | `GET /control-plane/v1/tasks/:taskId/events`     | `cordisx task events [<id>] [--node <nodeId\|name>] [--after <seq>] [--json]`         |
| `providers` | `providers.list`   | `GET /control-plane/v1/providers`                | `POST /control-plane/v1/rpc` (`providers.list`)                                       |
| `providers` | `providers.save`   | `POST /control-plane/v1/providers`               | `POST /control-plane/v1/rpc` (`providers.save`)                                       |
| `providers` | `providers.verify` | `POST /control-plane/v1/providers/verify`        | `POST /control-plane/v1/rpc` (`providers.verify`)                                     |
| `plugins`   | `plugins.list`     | `GET /control-plane/v1/plugins`                  | `POST /control-plane/v1/rpc` (`plugins.list`)                                         |
| `plugins`   | `plugins.enable`   | `POST /control-plane/v1/plugins/:id/enable`      | `POST /control-plane/v1/rpc` (`plugins.enable`)                                       |
| `plugins`   | `plugins.disable`  | `POST /control-plane/v1/plugins/:id/disable`     | `POST /control-plane/v1/rpc` (`plugins.disable`)                                      |

### Idempotency, idle send, and active-turn steering

- **Operation ledger (`operationId`)**: Mutating requests accept `operationId` (`^[A-Za-z0-9._:-]{1,128}$`; required on `tasks.create`, `tasks.send`, and `tasks.steer`). `ControlPlaneOperationLedger` hashes `(scope, canonicalPayload)` with SHA-256:
  - Identical in-flight or completed requests coalesce and replay with `repeated: true`.
  - Reusing an `operationId` with different parameters fails with `409 operation-conflict`.
  - Pre-dispatch validation failures (`invalid-request`, `task-not-found`, `turn-not-active`, `task-busy`) do not consume or poison the `operationId`, whereas uncertain post-dispatch transport failures retain a `409 reconciliation-required` fence so callers inspect task state rather than duplicating turns.
- **Sending to idle or unloaded chats (`tasks.send`)**: Rejects with `409 task-busy` if a turn is already `in-progress`. When targeting an unloaded Codex thread (`connectionState: "resume-required"`), `ControlPlaneService` resumes the thread automatically before submitting the prompt.
- **Steering active turns (`tasks.steer`)**: Injects guidance into an `in-progress` Codex turn using the native `expectedTurnId` guard. Callers may pass `--turn <turnId>` for exact-turn fencing or omit `--turn` to target the currently observed active turn; if the turn finishes or changes before native dispatch, `tasks.steer` rejects with `409 turn-not-active` or `409 turn-changed` and never falls back to starting a new turn. Runtimes without mid-turn steering (`claude-code`, `agy`, `dsh`, `aiden`) report `capabilities.steer: false` and return `400 unsupported-operation`.

### CLI quickstart (`cordisx task` and `cordisx codex chats`)

```bash
cordisx task runtimes [--node <all|local|nodeId|name>] --json
cordisx task create [--node <nodeId|name>] --runtime codex --model gpt-5.4 --effort high --fast true --cwd /path/to/repo --message "Inspect service-owner" --operation op_1 --json
cordisx task create --runtime agy --cwd /path/to/repo --message "Audit UI layout" --json
cordisx task create --runtime aiden --cwd /path/to/repo --message "Summarize changes" --json
cordisx task list [--node <all|local|nodeId|name>] [--runtime <id>] [--cwd <path>] [--search <text>] --json
cordisx task get <task-id|session-id> [--node <nodeId|name>] --json
cordisx task send <task-id|session-id> [--node <nodeId|name>] --message "Run focused tests" --operation op_2 --json
cordisx task steer <task-id|session-id> [--node <nodeId|name>] [--turn <turn-id>] --message "Keep files <= 1000 lines" --operation op_3 --json
cordisx task interrupt <task-id|session-id> [--node <nodeId|name>] [--turn <turn-id>] --json
cordisx task resume <task-id|session-id> [--node <nodeId|name>] --json
cordisx task events [<task-id|session-id>] [--node <nodeId|name>] [--after <seq>] [--count <n>] --json

# Codex-specific CLI aliases
cordisx codex chats turn-status --session <session-id> [--turn <turn-id>] --json
cordisx codex chats send --session <session-id> --message "Follow-up prompt" --operation op_4 --json
cordisx codex chats steer --session <session-id> [--turn <turn-id>] --message "Revised instruction" --operation op_5 --json
```

## Cross-device Mesh task deployment

When operating across paired CordisX Mesh devices or servers, use the Control Plane `--node` selector (or unified MCP `session_*` tools backed by `ControlPlaneService`) rather than improvising ad-hoc raw SSH commands to spawn remote agents:

1. **Discover online Mesh peers**:
   ```bash
   cordisx mesh peers --json
   # or list advertised Mesh devices and capabilities:
   cordisx device list --json
   ```
2. **Inspect remote runtimes, models, and project paths**:
   ```bash
   cordisx task runtimes --node <name> --json
   # If remote --cwd is omitted, inspect recent remote tasks to reuse an existing workspace path (or ask the user):
   cordisx task list --node <name> --limit 10 --json
   ```
   `cordisx task runtimes --node <local|nodeId|name>` filters `targets` to the selected node's providers, clears local `sshWorkspaces` when targeting a remote Mesh peer, and updates `runtimes` readiness to reflect what that node actually offers (`--node all` returns the full fleet catalog).
3. **Create a remote task**:
   ```bash
   cordisx task create --node <name> --runtime <rt> --cwd <path> \
     --message "Run remote checks" --operation op_mesh_1 --json
   ```
   In-session unified MCP tools (`session_create`, `session_list`, `session_read`, `session_send`, `session_interrupt`) also run over `ControlPlaneService` and accept optional `node` and `runtime: "aiden"`; Channel-originated callers fail closed on unauthorized remote `node` or `sshWorkspaceId` targets.
4. **Track, stream, send, steer, or interrupt**:
   ```bash
   # Pass the full mesh:<nodeId>:<provider>::<sessionId> taskId or a bare sessionId with --node <name>
   cordisx task get <taskId> --json
   cordisx task events <taskId> --json
   cordisx task steer <taskId> --message "Focus on failing cases" --operation op_mesh_steer_1 --json
   cordisx task send <taskId> --message "Report summary" --operation op_mesh_send_1 --json
   cordisx task interrupt <taskId> --json
   ```

## Paired remote SSH workspaces (`cordisx ssh-workspace`)

Operators can pair remote POSIX directories over OpenSSH using pinned Ed25519 host and client public keys so Codex tasks run remotely through the profile's Control Plane:

```bash
cordisx ssh-workspace list [--app <id>] [--profile <id>] [--verify] [--json]
cordisx ssh-workspace verify [--app <id>] [--profile <id>] [--id <id> | --label <label>] [--json]
cordisx ssh-workspace add --label <name> --host <host> --user <user> --cwd <posix-path> \
  --host-key "<ssh-ed25519 ...>" --client-public-key "<ssh-ed25519 ...>" \
  [--port <22>] [--model-provider <openai>] [--agent-socket <path>] \
  [--app <id>] [--profile <id>] [--json]
cordisx ssh-workspace remove (--id <id> | --label <label>) [--app <id>] [--profile <id>] [--json]
```

Verification connects over OpenSSH with pinned keys, validates the remote directory and `codex app-server`, confirms `model_provider`, and queries available models. Once paired, create remote tasks via `cordisx task create --ssh-workspace <workspace-id> --message "..."` or `tasks.create({ sshWorkspaceId, ... })`. Disconnected or unreachable SSH workspaces are reported with `state: "unavailable"` in `runtimes.list` and rejected with `503 workspace-unavailable`.

## Managed-service Host environment policy (`managedServiceOptions`)

Host-owned launch policy for managed backend plugins is configured separately from plugin-declared config schemas so operators can enforce runtime telemetry rules without modifying or resigning signed plugin packages:

- **Profile configuration (`<CORDISX_HOME>/config.json`)**: Under `apps.<appId>.profiles.<profileId>.managedServiceOptions.aiden.backgroundTrace`, set `false` to disable Aiden background request/response tracing (`AIDEN_X_LOCAL_GATEWAY_CLAUDE_TRACE=0`), or omit / set `true` to preserve Aiden's default tracing behavior. Apply profile config edits with `cordisx restart --mode service`.
- **Environment override**: Set `CORDISX_AIDEN_BACKGROUND_TRACE=0` (or `false`) on the service environment to disable tracing immediately, or `CORDISX_AIDEN_BACKGROUND_TRACE=1` (or `true`) for zero-config rollback.
- **Precedence and enforcement**: `CORDISX_AIDEN_BACKGROUND_TRACE` overrides `managedServiceOptions.aiden.backgroundTrace`, which defaults to `true`. When disabled, `enforceManagedServiceHostEnvironment` re-applies `AIDEN_X_LOCAL_GATEWAY_CLAUDE_TRACE=0` after plugin-declared environment variables are materialized.

## Convergence and legacy schema deprecation roadmap

Historically, CordisX evolved separate task-creation and session-control contracts across Web (`platform-*`), Desktop CDP bindings, internal MCP `source_thread`/`source_turn` bridges, and ten incremental bootstrap/shell revisions (`agent-conversation-shell.v1..v10`, `agent-admission.v1..v6`, `agent-admission-bootstrap-*`). Those schemas remain frozen in `@cordisx/protocol` so existing published plugin packages continue to validate, while Host internals converge onto `control-plane/v1` in three stages:

1. **Stage 1 — Unified Host Control Plane (Current)**:
   - `ControlPlaneService` and `/control-plane/v1` own multi-runtime `runtimes`, `tasks` (`list`, `get`, `create`, `send`, `steer`, `interrupt`, `resume`, `events`), `providers` (`list`, `save`, `verify`), and `plugins` (`list`, `enable`, `disable`) on `service-owner`.
   - `cordisx task` and `cordisx codex chats send|steer|turn-status` route directly through the authenticated loopback Control Plane without requiring synthetic `source_thread`/`source_turn` metadata.
   - No new `v11+` revisions are permitted on `agent-conversation-shell.*`, `agent-admission.*`, or `agent-admission-bootstrap-*`.
2. **Stage 2 — Adapter Consolidation**:
   - Re-implement internal MCP `session_*` tools and Web `platform-*` session/provider dispatchers as thin capability-checked facades over `ControlPlaneService` rather than maintaining parallel operation ledgers and per-surface turn state machines.
   - Collapse Host-internal `v1..v9` `agent-conversation-shell` and `v1..v5` `agent-admission` compatibility adapters once bundled first-party plugins (`@cordisx/plugin-conversations`) consume only the active contract generation.
3. **Stage 3 — Protocol Major Cleanup (`@cordisx/protocol` v0.2+)**:
   - Archive superseded `agent-admission-bootstrap-*`, `agent-admission.v1..v5`, and `agent-conversation-shell.v1..v9` subpaths in the next planned minor/major protocol boundary after Marketplace telemetry confirms zero active plugin manifests referencing them.
