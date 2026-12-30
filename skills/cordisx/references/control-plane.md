# Unified Agent Control Plane, SSH workspaces, and managed-service policy

Use the Unified Agent Control Plane when an authorized local caller (user terminal, Antigravity, Codex, Claude Code, or local automation) needs to inspect runtimes, create or drive tasks across Codex and ACP runtimes (`codex`, `claude-code`, `agy`, `dsh`, `aiden`), send follow-up turns to idle chats, steer active turns, pair remote SSH workspaces, verify model-service providers, or toggle profile plugins.

Check `cordisx task --help` and `cordisx ssh-workspace --help` first to confirm the installed CLI includes Control Plane support; see the [Host Control Plane specification](https://raw.githubusercontent.com/cordisx/cordisx/main/.agents/docs/control-plane.md) and [`@cordisx/protocol/control-plane/v1`](https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/.agents/docs/control-plane/v1.md) for normative schemas.

## 1. Symmetrical task & runtime CLI (`cordisx task` and `cordisx codex chats`)

All `cordisx task` subcommands accept `--app <id>`, `--profile <id>`, `--node <all|local|nodeId|name>`, and `--json`. Local profile owners authenticate automatically via the profile's `0600` loopback Control Plane token and never need to fabricate `--source-session`, `CODEX_THREAD_ID`, or a renderer `observationId`.

```bash
# Discover live runtimes (codex, claude-code, agy, dsh, aiden), models, efforts, and paired SSH workspaces
cordisx task runtimes [--node <all|local|nodeId|name>] --json

# Create a task on any supported runtime (local cwd, remote Mesh peer, or paired SSH workspace)
cordisx task create [--node <nodeId|name>] --runtime codex --model gpt-5.4 --effort high --fast true \
  --cwd /abs/path/to/repo --title "Refactor auth" --message "Inspect service-owner" \
  --operation op_unique_1 --json

cordisx task create --runtime agy --cwd /abs/path/to/repo --message "Audit UI layout" --json
cordisx task create --runtime aiden --cwd /abs/path/to/repo --message "Summarize changes" --json
cordisx task create --ssh-workspace <workspace-id> --message "Check remote build" --json

# List and inspect tasks (accepts <providerId::sessionId>, mesh:<nodeId>:<provider>::<sessionId>, or bare <sessionId>)
cordisx task list [--node <all|local|nodeId|name>] [--runtime <id>] [--provider <id>] [--cwd <path>] [--search <text>] [--limit <n>] --json
cordisx task get <task-id|session-id> [--node <nodeId|name>] --json

# Send a follow-up prompt to an existing idle chat (auto-resumes unloaded Codex threads)
cordisx task send <task-id|session-id> [--node <nodeId|name>] --message "Run focused tests" --operation op_send_1 --json
cordisx codex chats send --session <session-id> --message "Run focused tests" --operation op_send_1 --json

# Steer an active in-progress Codex turn (exact --turn <id> or current active turn; never starts a new turn)
cordisx codex chats turn-status --session <session-id> [--turn <turn-id>] --json
cordisx task steer <task-id|session-id> [--node <nodeId|name>] [--turn <turn-id>] --message "Keep files <= 1000 lines" --operation op_steer_1 --json
cordisx codex chats steer --session <session-id> [--turn <turn-id>] --message "Keep files <= 1000 lines" --operation op_steer_1 --json

# Interrupt an active turn, resume an unloaded session, or stream live SSE events
cordisx task interrupt <task-id|session-id> [--node <nodeId|name>] [--turn <turn-id>] --json
cordisx task resume <task-id|session-id> [--node <nodeId|name>] --json
cordisx task events [<task-id|session-id>] [--node <nodeId|name>] [--after <sequence>] [--count <n>] --json
```

### Cross-device Mesh task workflow

When deploying or managing tasks on another paired Mesh device or server, always use the Mesh Control Plane workflow instead of improvising ad-hoc raw SSH commands to spawn remote agents:

1. **Discover online peers**:
   ```bash
   cordisx mesh peers --json
   # or inspect advertised Mesh devices and capabilities:
   cordisx device list --json
   ```
2. **Inspect remote runtimes, models, and project path**:
   ```bash
   cordisx task runtimes --node <name> --json
   # If remote --cwd was not specified, inspect recent remote tasks to reuse an existing project path (or ask the user):
   cordisx task list --node <name> --limit 10 --json
   ```
3. **Create the remote task**:
   ```bash
   cordisx task create --node <name> --runtime <rt> --cwd <path> \
     --message "Run integration suite" --operation op_mesh_1 --json
   ```
   Inside an agent session using the Host MCP bridge, unified MCP tools (`session_create`, `session_list`, `session_read`, `session_send`, `session_interrupt`) also route through the same `ControlPlaneService` core and accept optional `node` and `runtime: "aiden"`.
4. **Track, stream, send, steer, or interrupt**:
   ```bash
   # Accepts full mesh:<nodeId>:<provider>::<sessionId> taskId or bare <sessionId> with --node <name>
   cordisx task get <taskId> --json
   cordisx task events <taskId> --json
   cordisx task steer <taskId> --message "Focus on failing specs" --operation op_mesh_steer_1 --json
   cordisx task send <taskId> --message "Summarize results" --operation op_mesh_send_1 --json
   cordisx task interrupt <taskId> --json
   ```

### Idempotency and safety invariants

- **Stable `operationId`**: Supply a unique `--operation <id>` (`^[A-Za-z0-9._:-]{1,128}$`) whenever automated retry deduplication matters. Identical retries replay with `"repeated": true`; reusing an ID with different parameters fails with `409` (`operation-conflict`).
- **Uncertain effects (`reconciliation-required`)**: If transport drops after dispatch, inspect `cordisx task get <id> --json` before retrying with a new `operationId`. Pre-dispatch rejections (`task-busy`, `turn-not-active`, `turn-changed`, `invalid-request`) do not consume the `operationId`.
- **Active-turn steering**: Only `codex` advertises `capabilities.steer: true`. If the target turn finishes or changes before native dispatch, `steer` rejects (`turn-not-active` or `turn-changed`) rather than queueing or starting a new turn. On ACP runtimes (`claude-code`, `agy`, `dsh`, `aiden`), use `cordisx task interrupt` followed by `cordisx task send`.
- **Two-tier trust boundary**: Channel callers (`--context`) and sandboxed renderer plugins cannot use local owner chat `send`, `steer`, or `turn-status`; Channel agents continue using scoped `session_*` MCP tools within their bound authorization.

## 2. Authenticated loopback HTTP/RPC & SSE (`/control-plane/v1`)

When a local tool or agent integrates over HTTP instead of spawning the CLI:

1. Resolve `<CORDISX_HOME>` (`$CORDISX_HOME` or `~/.cordisx`), `<appId>` (default `codex`), and `<profileId>` (default `default`).
2. Read `<CORDISX_HOME>/run/control-plane/<appId>/<profileId>/server.json` (`0600`) and verify the recorded `pid` is alive, `baseUrl` is `http://127.0.0.1:<port>/control-plane/v1`, and `tokenFile` points to `<CORDISX_HOME>/run/control-plane/<appId>/<profileId>/access-token` (`0600`). Never print or disclose the `cpx_<64-hex>` bearer token in user-visible output or logs.
3. Call `POST <baseUrl>/rpc` with `Authorization: Bearer <token>`, `Content-Type: application/json`, and **no** browser `Origin` or cross-site `Sec-Fetch-Site` header (browser cross-origin headers fail closed with `403 forbidden-origin`):
   - `runtimes.list`
   - `tasks.list`, `tasks.get`, `tasks.create`, `tasks.send`, `tasks.steer`, `tasks.interrupt`, `tasks.resume`
   - `providers.list`, `providers.save` (`{ expectedRevision, services, operationId? }`), `providers.verify` (`{ providerId?, probeUpstream?: true }`)
   - `plugins.list`, `plugins.enable` (`{ pluginId, operationId? }`), `plugins.disable` (`{ pluginId, operationId? }`)
4. Stream live `cordisx.control-plane.task-event/v1` events via `GET <baseUrl>/tasks/<encodeURIComponent(taskId)>/events?afterSequence=<n>` with `Authorization: Bearer <token>` and `Accept: text/event-stream`.

## 3. Paired remote SSH workspaces (`cordisx ssh-workspace`)

Pair remote POSIX directories over OpenSSH with pinned Ed25519 host and client public keys so Codex tasks run remotely under the profile's Control Plane:

```bash
cordisx ssh-workspace list [--app <id>] [--profile <id>] [--verify] [--json]
cordisx ssh-workspace verify [--app <id>] [--profile <id>] [--id <id> | --label <label>] [--json]
cordisx ssh-workspace add --label <name> --host <host> --user <user> --cwd <posix-path> \
  --host-key "<ssh-ed25519 ...>" --client-public-key "<ssh-ed25519 ...>" \
  [--port <22>] [--model-provider <openai>] [--agent-socket <path>] \
  [--app <id>] [--profile <id>] [--json]
cordisx ssh-workspace remove (--id <id> | --label <label>) [--app <id>] [--profile <id>] [--json]
```

`add` and `verify` test the pinned SSH connection, confirm the remote `cwd` and `codex app-server`, validate `model_provider`, and query remote models before admitting the workspace into `cordisx task runtimes`.

## 4. Managed-service Host policy & Aiden background trace toggle

CordisX provides a Host-enforced opt-out for Aiden managed-service background request/response tracing (`AIDEN_X_LOCAL_GATEWAY_CLAUDE_TRACE=0`) without modifying or resigning the installed Aiden plugin package:

- **Profile configuration (`<CORDISX_HOME>/config.json`)**: Set `apps.<appId>.profiles.<profileId>.managedServiceOptions.aiden.backgroundTrace` to `false` (boolean) and restart the profile service (`cordisx restart --mode service`). Omitting the key or setting `true` preserves Aiden's default tracing behavior.
- **Process environment override**: Set `CORDISX_AIDEN_BACKGROUND_TRACE=0` (or `false`) before starting/restarting the service to disable background tracing immediately, or `CORDISX_AIDEN_BACKGROUND_TRACE=1` (or `true`) for immediate rollback.
- **Precedence**: `CORDISX_AIDEN_BACKGROUND_TRACE` > `managedServiceOptions.aiden.backgroundTrace` > `true`. Host policy re-applies `AIDEN_X_LOCAL_GATEWAY_CLAUDE_TRACE=0` after plugin-declared environment variables are materialized so a plugin manifest cannot re-enable disabled tracing.
