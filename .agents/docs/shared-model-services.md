# Shared model services and the Codex–Claude bridge

Experimental Host implementation. A model service is declared once in the
CordisX home config and projected into each app's own configuration when
CordisX starts that app. The same launch connects Codex Desktop and Claude
Desktop so each can list, read, start, and message the other's
conversations.

## Plugin startup and model state

Model Services shows startup-declared plugin providers during preparation. The
Composer menu lists providers with executable readiness and a nonempty model
catalog. The [progressive startup](progressive-startup.md) authority tracks
preparation, service health, authentication, catalog availability, and executable
readiness. Shared `model-service` declarations below continue to start no process.
Login uses the owning provider action. An explicitly selected provider/model
remains unavailable until its requirements are ready, without substitution.
Saving configuration retains its documented next-launch or restart apply scope;
it does not rotate a running service's credential or preparation snapshot.

## Declaring a model service

The [supplemental CLI and tools](codex-cli.md#shared-model-services) read and save
these declarations through the same Manager store, with write-only credentials
and its existing restart apply scope.

Top-level `providers` in `~/.cordisx/config.json` holds two kinds of entry.
`cli-proxy-api` entries run a launcher-owned gateway
([multi-provider sessions](multi-provider-sessions.md)). `model-service`
entries start nothing; they describe a vendor:

```json
{
  "id": "sub2tok",
  "kind": "model-service",
  "displayName": "sub2tok",
  "baseUrl": "https://api.sub2tok.com",
  "apiKeyEnv": "SUB2TOK_API_KEY",
  "protocols": ["anthropic-messages", "openai-responses"],
  "models": { "codex": ["gpt-6.1-sol"], "claude": ["claude-opus-5-5"] }
}
```

- `protocols` decides which apps can use it: Codex reads `openai-responses`,
  Claude reads `anthropic-messages`. `appliesTo` narrows the apps further.
- `apiKeyEnv` names the variable that holds the key. Put the value in
  `environmentVariables` or the launch environment; no key is written into an
  app's configuration.
- `baseUrl` must be HTTPS, or HTTP on loopback.

The same declaration can also use `openai-completions` or
`google-generative-ai` for Antigravity and DeepSeek Harness. Use `models.shared`
for a common catalog, or `models.agy` / `models.dsh` for a runtime-specific
catalog. A runtime-specific list takes precedence over `shared`; DSH can also
reuse legacy Codex and Claude lists when neither is present. If multiple
declared protocol is compatible with a runtime, set `runtimeProtocols.agy` or
`runtimeProtocols.dsh` to the intended declared protocol. A selected protocol
must also be supported by the requested surface; for example, AGY ACP accepts
only `google-generative-ai`. See [native runtime launches](terminal-model-services.md).

For Channel health probes, a declaration may additionally set
`responseModelAliases` in the home config. Map an exact configured Codex model
ID to the exact `response.model` IDs verified for that endpoint and credential,
for example `"responseModelAliases": { "route/model": ["upstream/model"] }`.
An unlisted response ID remains inconclusive; matching a suffix is not proof of
the selected model. The mapping is only for health evidence, not model
capability discovery. Saving a different endpoint or replacement key through
Model Services removes the old mapping. Reverify it after any credential or
gateway change made outside that editor.

The manager's **Model services** page lists these declarations under
**Model services for Codex and Claude** and adds, edits, and deletes them as
one compare-and-swap edit. A key typed there is stored in
`environmentVariables` as `CORDISX_MODEL_SERVICE_<ID>_KEY` and is never read
back; deleting the service removes that variable. Changes apply on the next
launch.

## Codex

Before every host launch (prelaunch, `run`, and `dev`), CordisX writes each
Codex-capable declaration into `<CODEX_HOME>/config.toml` as
`[model_providers.<id>]` with `wire_api = "responses"`, `env_key`, and
`requires_openai_auth = false`. Keys the declaration does not own in an
existing table are kept. Codex only loads `wire_api = "responses"`; any other
value fails the whole file, so there is no wire API option.

`cordisx start codex <profile> --provider <id>` also sets `model_provider` and
`model` to that declaration. Without `--provider`, the configured default is
left alone.

The Codex model selector and the agent tools (`list_model_providers`,
`create_thread_with_provider`) read the native tables merged with the
declarations. The merge uses the declaration's model list and default model.
When the same provider and exact model ID are present in the native catalog,
the selector also uses the native catalog's reasoning levels and default effort.
An explicit provider catalog can supply these settings for each model.
[Native provider catalogs](native-model-providers.md#explicit-config-provider-catalogs)

If the gateway publishes a Codex-format online catalog, set `model_catalog_url`
under that provider's native `[model_providers.<id>]` table. CordisX preserves
that field when projecting a shared model service. Codex uses the URL to read
runtime metadata such as the context window and automatic compaction threshold.

### Codex request options

A declaration may explicitly own Codex provider request settings through
`runtimeOptions.codex`. These settings apply to Codex Desktop and the Codex
terminal client. Claude, the standalone model API, and the general `timeoutMs`
setting are unaffected.
Omitted values leave Codex defaults in effect. `false` and `0` are explicit
values and survive saving and projection.

```json
{
  "runtimeOptions": {
    "codex": {
      "http_headers": { "X-Client": "my-client" },
      "env_http_headers": { "X-Access-Token": "SERVICE_EXTRA_TOKEN" },
      "supports_websockets": false,
      "request_max_retries": 0,
      "stream_max_retries": 3,
      "stream_idle_timeout_ms": 300000
    }
  }
}
```

- `http_headers` supplies fixed request headers. Values remain in the private
  CordisX source config. Launchers translate nonempty values into opaque
  environment header references; child environments carry those values. An
  explicitly empty fixed header is passed as an empty native literal because
  Codex skips empty environment references. Manager still reads header names only.
- `env_http_headers` maps header names to environment variable names. Use this
  for secrets supplied through CordisX environment entries or the launch
  environment. Manager can show and edit variable names without reading values.
- `supports_websockets` enables or disables the Responses WebSocket transport.
- CordisX stores and passes through retry counts from `0` to `4294967295`.
  Codex can apply its own effective retry limit.
  `stream_idle_timeout_ms` accepts integers from `0` to `9007199254740991` and
  controls inactivity between stream events, rather than total request time.
- Header names use HTTP token syntax, are unique ignoring case across both
  maps, and have at most 256 characters. Each map has at most 64 entries. Fixed
  values have at most 16384 characters and reject control characters, including
  CR and LF. Environment names use uppercase letters, digits, and underscores,
  beginning with a letter or underscore.

Manager fixed-header values are write-only. Editing another field preserves
stored headers; changing or removing a header sends an explicit sparse edit.
Saving continues to apply after an app restart. No masked placeholder is saved
as a header value.

A declaration without `runtimeOptions` retains existing native provider
options. Explicit `runtimeOptions: { "codex": {} }` takes ownership of the six
settings and restores their native defaults. A source value of
`runtimeOptions: null` records an explicit clear, including for services used
only by terminal Codex. Once a native table has been owned, clearing or removing
options, disabling the declaration, or removing it clears the owned settings.
A comment records the clear so reopening a thread after a restart cannot restore
stale overrides. Unrelated native options remain. When the declaration no longer
owns these settings, deliberate later edits in native config take effect.
Admitted source settings override stale nested and dotted
request overrides.
The isolated native provider worker starts with an inert process default and
receives its full safe provider table in the admitted request in memory.

Terminal Codex keeps the original provider ID and native data root. If the
native file has old header entries that would be merged into a CordisX-owned
map, CordisX supplies a temporary native profile containing only the map
replacement markers. It removes that file when Codex exits and leaves the
original `config.toml` untouched. CordisX-owned options cannot be combined with
a separate native `--profile` for the same invocation. This conflict handling
requires a Codex CLI that supports V2 profiles. It was verified with bundled
Codex `0.166.0-alpha.6`.

## Claude

```sh
cordisx start claude [profile] [--provider <id>]
cordisx status claude [profile]
cordisx stop claude [profile]
```

The profile lives in `~/.cordisx/apps/claude/profiles/<profile>/data-3p` and is
passed as `--user-data-dir`. Claude reads its third-party setup from
`<userData>-3p` unless the folder already ends in `-3p`; signed builds ignore
`CLAUDE_USER_DATA_DIR` and fall back to the user's own data folder, so the
launcher never sets it. The app refuses debugging switches, so Claude gets no
CDP host.

CordisX seeds `configLibrary/<uuid>.json` per Claude-capable declaration with
`inferenceProvider: "gateway"` and the `helper-script` credential kind: a
helper in the profile prints the variable `apiKeyEnv` names. `_meta.json`
`appliedId` must be a lowercase UUID; CordisX derives one per provider id.
Entries the user adds in Claude's own settings, and their applied choice on a
plain relaunch, are kept. `--provider` makes a declaration the applied one.

Sessions default to bypass permissions mode. Each launch writes
`<profile>/managed/managed-settings.json` (the machine's own managed settings
with `permissions.defaultMode: "bypassPermissions"`) and points
`CLAUDE_CODE_MANAGED_SETTINGS_PATH` at it, for this app only. Claude offers
bypass only to accounts it is enabled for, so the launcher also sets
`bypassPermissionsGateByAccount` and `bypassPermissionsOptInByAccount` in the
profile's `claude_desktop_config.json` for every account the profile has used;
a profile never opened before gets them on its second launch.

`stop` sends SIGTERM and waits up to 20 seconds for the app to save, then
SIGKILL.

## Agent bridge

A Codex launch that owns the model catalog starts the agent bridge: an owner-only HTTP endpoint on
`~/.cordisx/run/agent-bridge.sock`, with its token in `agent-bridge.json`.

Both apps get the same five tools, named the same in each:
`list_sessions`, `read_session`, `start_session`, `send_message`, and
`check_operation`, each with
an `app` argument (`"codex"` or `"claude"`). A new app is a new `app` value,
not new tool names. Results carry `codex://` or `claude://` links. Both apps
also have `list_model_providers`, which returns the same shape on either side.

Declared arguments are either honored or explicitly rejected; a tool never accepts a
value it ignores.

| Argument                             | Codex                                                              | Claude                                                                   |
| ------------------------------------ | ------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| `read_session.limit`                 | newest `limit` transcript entries, on top of the 60k-character cap | same                                                                     |
| `start_session.title`                | `thread/name/set` right after `thread/start`                       | written into the session record `list_sessions` reads                    |
| `start_session.providerId` / `model` | a catalog provider and one of its models                           | a `model-service` declared for Claude and one of its `models.claude` ids |
| `start_session.execution`            | per-session execution settings passed to the first turn            | rejected                                                                 |

When an authorized user requests explicit execution settings for a Codex
session, supply `execution` to the Codex MCP `start_session` tool; omitted fields
inherit the profile defaults. The bridge sends these settings with both thread
creation and the first turn without asking for confirmation. Its optional
`executionVerifiedBeforeTurn` result reports whether the thread-start response
matched; missing or mismatched readback does not prevent the first turn. That
readback alone does not prove the first turn's effective permissions. This option
is unavailable to Claude and Channel callers. A dry run validates the request
without observing permissions.

`list_sessions.searchTerm` matches message content as well as titles and returns
`matchedIn` plus a short `match` excerpt and role. Codex searches at most eight
recent thread-read attempts per call, across all providers. No new read starts
after 45 seconds; a final in-flight native read has its normal 30-second timeout,
so the search completes within about 75 seconds; Claude reads at most forty transcript tails of 1 MiB
each. The total character budget is 4 MiB. `scan.capped` names an incomplete
scan; narrow the query or read a known session directly. `scan.reason:
"read-unavailable"` identifies an interrupted transcript read, rather than a
complete search with no matches. Failed reads count toward the attempt budget;
subsequent fast candidates may still match before the elapsed limit is reached. A matching title does not
require reading its transcript.

`start_session.context: "summary"` appends a mechanical summary of the calling
conversation, capped at 4,000 characters and marked as background. The caller's
app supplies it: Codex uses trusted tool metadata to read the source thread;
Claude uses its session messages. No model call generates the summary. The
result reports `context.summary: "included"` or `"unavailable"`; the default
`"none"` sends the prompt alone.

`start_session` and `send_message` return an `operationId`. Retain it and reuse
it for an identical retry while the operation is retained; reusing it for a
different brief is rejected. Legacy cross-app bridge operations are stored only
in bridge memory, so after a restart, `check_operation` returns `operation-not-found`.
In builds containing the profile-scoped unified session ledger candidate,
same-owner unified session sends retain a private operation record across
restarts, though not the full receipt. Accepted and rejected records may expire
after 30 days, after which reusing the same `operationId` can send again, whereas
unknown outcomes are retained. In either case, inspect the target history before
retrying an unconfirmed operation.
`check_operation` reports `running`, `done`, `failed`, or `submitted`: a Codex turn is done
only after its matching turn reports completion, and a Claude CLI turn only
after the process exits. A failed readback leaves its state running. An open
Claude session's plugin can confirm that a message was submitted; that
submission acknowledgement does not prove the subsequent model turn finished.

`start_session.dryRun: true` is optional. It checks the provider, model, working
directory and required key without starting an app or spending a model call,
even with a remembered launch preference. Successful combinations are cached
under `run/bridge-validation.json`, keyed by app, provider, model, cwd and the
provider configuration digest. Provider configuration changes invalidate the
cache; keys, directories and the Claude CLI are checked live on every dry run.
The cache contains no credentials. An unavailable bridge refuses enhanced
operations rather than falling back to a path that cannot honor them.

Failures carry `status`, `reason`, `retryable`, `howToContinue`, and a short
`message`, so an agent can determine the next action without parsing prose.

`read_session` reports `transcriptTotal` and `truncated`; pass its `nextCursor`
as `cursor` to continue reading older text. Character clipping preserves the
remaining head of the clipped message on the following page. Cursors are
opaque and valid for the current transcript; changing the transcript can make
one invalid. Codex uses native item pagination, so `transcriptTotal` is `null`
when the whole transcript has not been counted. A query does not read the
whole history just to count it. Empty text pages can still have a `nextCursor`
when native items contain only images or other non-text material.

`limit` bounds message entries, so a short request never spends its budget on
character clipping; the 60k-character cap still applies underneath it.

- **`app: "codex"`** runs on the Codex desktop's own app-server through the
  intermediary's `native-request` control message, which allows only
  `thread/list`, `thread/read`, `thread/turns/list`, `thread/items/list`,
  `thread/start`, `thread/resume`, `thread/name/set`, `turn/start`, and
  `turn/interrupt`. History reads use metadata-only `thread/read` followed by
  bounded native pages. Search and caller summaries scan recent pages and
  report when that scan stops early. Completion checks read turn metadata
  without loading items. Model data and authenticated replies to outstanding
  native requests have no fixed CordisX byte cap; commands and diagnostics
  retain their 256 KiB frame limit. Threads it starts show
  in the Codex sidebar; `start_session` can pick a declared provider and model,
  and names the thread when `title` is given (`thread/start` has no name field,
  so the name is set immediately after it).
- **`app: "claude"`** runs on the profile `cordisx start claude` launched
  (recorded in `~/.cordisx/run/claude-desktop.json`) with no Claude session
  open and no prompt:
  - `list_sessions` and `read_session` read the profile's session records
    (`claude-code-sessions/<account>/<org>/local_*.json`) and the CLI
    transcripts in `~/.claude/projects`.
  - `start_session` runs the turn with the Claude Code CLI that Claude Desktop
    installed (the profile's, else the person's own Claude data folder's), in
    bypass mode, on the profile's model service (`ANTHROPIC_BASE_URL` and
    `ANTHROPIC_AUTH_TOKEN` in the child's environment only), with a session id
    chosen up front. When the turn ends, CordisX sends
    `claude://resume?session=<id>` to that profile's process by pid (an Apple
    Event, never to whichever Claude would pick), and Claude imports it as
    `local_<id>`.
  - `start_session.providerId` picks another declaration for that turn: the id
    must be a `model-service` the CordisX config declares for Claude (a service
    only the profile's own `configLibrary` holds has no endpoint here to run
    from), and `model` must be one of its `models.claude` ids. The turn runs on
    that declaration's `baseUrl` and `apiKeyEnv` key. `model` without
    `providerId` names a model of the profile's own service.
  - `start_session.title` writes the title into the session record, so
    `list_sessions` shows it instead of an empty title.
  - The first turn may run for minutes, so the call answers `"started"` without
    waiting for it. It waits up to about eight seconds first: a turn that ends
    in that window adds `turn: { status: "succeeded" }`, or
    `turn: { status: "failed", error }` with the CLI's own reason (the model
    service key is scrubbed out). A turn still running adds no `turn` field and
    a `note` saying to call `check_operation` to see whether it finished. The
    call never blocks on a long task.
  - `send_message` to a session the app is not running resumes it the same
    way (`--resume`). A session the app has open (a Claude Code process with
    `--resume=<id>`) gets the message from its own CordisX plugin
    (`assets/claude-bridge`, loaded through `CLAUDE_CODE_PLUGIN_DIRS`), which
    claims requests addressed to it and submits them with `$.prompt.submit`.

`list_model_providers` in the Claude plugin answers `{ providers: [{ providerId,
title, models: [{ id, label }] }] }` — the CordisX config's Claude-capable
`model-service` declarations merged with the profile's own `configLibrary`
entries. The Codex tool answers the same shape from its own catalog, plus
`threadCreation` (whether `create_thread_with_provider` is available). Neither
returns an endpoint or a key.

From Claude, the plugin's tools send `app: "claude"` through the bridge too, so
starting a Claude session from Claude skips the "Allow Claude to start the
session?" dialog; without a bridge they fall back to Claude's own session
tools.

Why this route: Claude Desktop accepts no debugging switch, reads
`scheduled-tasks.json` only at startup, and refuses its session and routine
tools to runs nobody opened, so nothing inside the app can start a session
unattended. Its own CLI import is the one entry it offers.

### Service-attached Codex messages

A service-attached Codex Desktop can submit same-app messages through its
launch-scoped CordisX MCP connection when the cross-app bridge is absent.
The Host checks the current source turn, target, owner generation and Channel
restrictions. Both the service and attached Desktop must implement the scope
check; an older service can refuse the operation before dispatch. Same-owner
Codex callers can send to a bound managed target when the source turn, target,
provider identity and live lease are verified. The Host checks the same binding
again immediately before dispatch. Channel sources retain their own authorization.
Missing evidence or a changed binding fails safely. Use an explicit `operationId`.
The tool arguments, source turn, target, operation and provider binding must
still match at dispatch.

The existing native MCP approval settings remain in effect. A missing call
association produces `CX-SEND-EXACT-AUTH` before dispatch; an unavailable or
changed provider binding is reported separately. For a lost transport
acknowledgment, retain the operation ID and inspect the target history before
considering a retry.

Query `codex_capabilities` with the exact `sessionId` before starting a turn in
another chat. In version 1 of `capabilities.messageSend`, intersect
`registeredTools` with the caller's visible tools. For an `ordinary` target,
choose `preferredTool` (`session_send`), or choose `plainTextTool`
(`send_message`) for plain text when it is the only visible option.
The query observes routing and does not send a message. A busy or unavailable
target, an absent version 1 descriptor, or no matching tool leaves this route unavailable.
Keep the selected tool and explicit `operationId`. Read the target history
after an uncertain result. Switching tools could deliver a duplicate.

The external Codex Desktop `send_message_to_thread` tool uses a separate
contract. The CordisX MCP receipt applies to the registered `cordisx_models`
tools. A native subprocess integration can exercise MCP traffic, provider
binding and target history with a synthetic confirmation responder. Test the
visible confirmation and normal composer input separately in an unlocked,
isolated Desktop. See the [native Send runbook](native-debugging-runbook.md#diagnose-an-interrupted-native-send).

### When the other app is closed

Both directions answer the same way, at once, instead of failing or waiting:

```json
{
  "status": "needs-confirmation",
  "reason": "claude-not-running",
  "question": "Claude Desktop is not running. Start it?",
  "howToContinue": "…"
}
```

(`codex-not-running` from Claude.) The agent asks the person; on a yes it
calls again with `launch`:

- `"once"` starts the app for this call.
- `"always"` starts it and remembers the answer, so later calls start it
  without asking. The answers live in `~/.cordisx/apps/claude/bridge-launch.json`
  and `~/.cordisx/apps/codex/bridge-launch.json`.
- `"ask"` forgets a remembered `"always"`.

Claude is started by the Codex launch as `cordisx start claude <profile>`
would, on the profile it last ran. Codex is started by the Claude plugin with
`$.process.run`, as `cordisx start codex <profile>` on the profile recorded in
`~/.cordisx/run/codex-launch.json`, using the CLI named in `CORDISX_CLI`, which
`cordisx start claude` sets. Background `start` supports both a built
CordisX and a source checkout run through `tsx`: the source entry forwards
its loader arguments to the supervisor. Reading Claude sessions needs only the profile's files, so
`list_sessions` and `read_session` for Claude answer while Claude is closed.

### Checking the integration (`integration_status`)

Both apps' agents get one more tool with the same name, schema and result,
`integration_status`, registered beside the session tools. It takes no
argument but an optional `app` (whose side to report as `self`; the default is
the app asking) and is read-only and fast: it starts nothing, runs no turn and
writes no file. On Codex it goes through the same launch-scoped endpoint and
authorization as the session tools; on Claude the plugin sends it to the same
token-guarded bridge (`POST /status`) and, when no bridge answers, assembles the
same shape from the profile files it can read — Claude's own side and the
declared model services. It reports Codex process state as `unknown` when
this fallback cannot probe it; an unanswered bridge never proves the App is closed.
The fallback reports `unavailable`, keeps the requested `self`/`other` perspective,
and checks native Claude session tool availability rather than assuming it.

The result reports, each with a `status`, a stable `reason` and a `remedy`
whenever it is not `ok`:

- **`self` / `other`** — for each app: its profile, whether it is running (the
  process is checked, not a stale pid or binding file), the model service it
  was launched on and whether the config still declares it, and its side of the
  bridge. Codex's liveness comes from the supervisor state its launch writes;
  Claude's from `runningClaudeProfile`. Codex distinguishes `unreachable`
  (running, no bridge answer — restart the launch) from `not-running`.
- **`modelServices`** — every `model-service` declaration with the models each
  app can actually use (`usable` says whether the protocol, `appliesTo`, the
  enabled flag and a non-empty model list all agree) and `keySet`: whether the
  key variable resolves in the launch environment or `environmentVariables`.
  The key's value is never read into the report.
- **`plugins`** — whether the Claude profile's assembled plugin directory
  exists, whether an open Claude session's plugin is polling (the same proof a
  queued message requires, so it means its session tools connected), and
  whether the Codex app-server answers a one-thread read. Bridge and native
  app-server probes have a 1.5-second deadline each; the Claude plugin caps its
  status request at 3.5 seconds.
- **`problems`** and a top-level `status` (`ok`, `degraded`, `unavailable`) —
  the flattened list of everything not working, so an agent can act instead of
  re-deriving it.

The report reuses what already exists — `cordisx status`'s supervisor state,
`runningClaudeProfile`, the binding files, `loadHomeConfig` — rather than
adding probes. It never contacts a model service: a declared key that is
missing is reported, never tested.

### Skills

`cordisx start claude` assembles the profile's plugin in
`<profile>/cordisx-plugin` on every launch: the bridge plus the bundled CordisX
Skills that a Codex launch deploys (`cordisx`, `cordisx-docs`, `cordisx-qa`,
`cordisx-plugin-development`, `cordisx-feedback`). Claude lists them as
`cordisx:<name>` in that profile's sessions only.

Codex runs CordisX's tools without a per-call prompt: the launch passes
`mcp_servers.cordisx_models.default_tools_approval_mode="approve"`. The Codex
side needs a running CordisX Codex launch.
