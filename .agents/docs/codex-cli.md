# Supplemental Codex CLI and tools

Experimental Host implementation. These commands use the selected running
CordisX profile's management endpoint, except the local startup configuration
commands documented below. They do not launch an App or another
Codex app-server. Check `cordisx codex capabilities` before choosing an operation;
a command advertised in help may be unavailable in the selected runtime.

Prefer native Codex tools for ordinary chat creation, sending, reading and project
organization. CordisX supplements provider-aware creation/selection, execution
settings and shared model-service management. The CLI and MCP adapters dispatch
to the same Host services that own these operations. Channel retains its own
source-user authorization and consumes the common execution service.

## Session targets and defaults

```sh
cordisx codex providers list
cordisx codex chats provider set --session CHAT --provider PROVIDER --model MODEL
cordisx codex chats settings get --session CHAT
cordisx codex chats settings set --session CHAT --revision 0 --effort high --work-mode plan
cordisx codex chats settings reset --session CHAT --revision 1
cordisx codex defaults get
cordisx codex defaults set --revision 0 --execution workspace-write --approval on-request
```

All commands accept `--profile ID`; this selects a Codex profile even when the
home's default App is Claude. Only `--host local` is supported. Chat commands
accept an explicit `--session` or the current `CODEX_THREAD_ID`, except exact
turn commands, which require an explicit target. If neither is
available, the request fails; it never changes defaults. `defaults` commands
explicitly address future chats in that profile and do not modify existing chats.

Read the revision before each write: an absent chat record uses revision `0`.
`settings set` replaces the saved override; preserve fields the user wants to
keep. `reset` clears that override. Settings support execution mode, approval,
reasoning effort, work mode and network access. Writes report `saved`; the next
native turn consumes the settings, and matching native observation confirms
application. Unsupported modes/models and named permission-profile conflicts
remain errors rather than silent substitutions.

Provider selection uses the existing admitted catalog and idle-thread native
resume path. It does not send a message or interrupt a running turn. A result of
`reconciliation-required` means the effect is uncertain; inspect the chat before
retrying. Fast and project switching use the supplemental configuration service:

```sh
cordisx codex defaults model get
cordisx codex defaults model set --revision 0 --provider PROVIDER --model MODEL --fast false
cordisx codex chats fast get --session CHAT
cordisx codex chats fast set --session CHAT --revision 0 --fast true
cordisx codex chats project get --session CHAT
cordisx codex chats project set --session CHAT --revision 0 --project NATIVE_PROJECT_ID
cordisx codex chats reviewer get --session CHAT
cordisx codex chats reviewer set --session CHAT --revision 0 --reviewer auto_review
```

Reviewer changes are local-management-only, require an idle chat and the current
configuration revision, and use native settings readback to distinguish applied
from pending or uncertain effects. `user` restores manual review. The setting
does not change the sandbox, network or approval policy, or answer pending
requests. Existing execution overrides are preserved. Availability depends on
native runtime support for reviewer settings; older runtimes may reject the
operation. A Channel-originated agent cannot change its own reviewer.

To select the automatic reviewer's model separately from the working model,
use [approval review model configuration](approval-review-models.md). It is an
operator-owned profile startup setting; it does not change the chat strategy
and does not provide live per-chat model overrides.

Model defaults are a separate profile-owned `chatCreation` layer in `config.json`.
They apply to future ordinary native/API chats. Explicit native selections take
precedence. Channel merges its own model rules over these defaults; changing
provider without a model selects the new provider's own default. An explicit
Fast `false` remains an intentional selection. Defaults never rewrite old chats.

Fast and project share each chat's configuration revision in the private profile
`codex-chat-configuration.json`. Writes require an idle loaded chat and never
interrupt one. Fast validates native model-catalog support. Project switching
uses native project tools on Desktop; an opt-in headless service uses the
operator-controlled workspace catalog described in the [Channel guide](channel-cli.md#provider-model-effort-fast-and-project).
Both canonicalize target directories and update cwd plus sandbox writable roots.
An old full-access chat narrows to workspace-write; read-only remains read-only.
Headless workspace-write also permits its private Channel transport directory,
without granting the rest of the temporary directory. On subsequent turns the
saved project binding wins over old cwd and sandbox payloads. A removed project
or changed roots fail explicitly. Native settings observation confirms `applied`;
`pending` and `reconciliation-required` require inspection. Headless projects
do not create Desktop sidebar membership. Channel callers may read their authenticated bound tasks and
request Fast/project changes through the same field-specific permissions and
approval workflow as Channel commands. Their existing `--context` identifies
the incoming actor; switching CLI entry points cannot bypass those rules.
Fast values and project IDs can be constrained independently. The common chat
configuration revision and Channel task revision are separate: read the matching
entry point's revision before requesting a change. Local user CLI can address
a bound chat explicitly.

## Provider-aware creation

```sh
cordisx codex chats create --provider PROVIDER --model MODEL \
  --effort high --message "Work on this task" --operation STABLE_ID --project NATIVE_PROJECT_ID
```

This uses [the existing native task creation path](native-agent-task-creation.md),
including native project resolution before the first message. Omit `--project`
for a projectless target. Source identity must identify an actual calling chat
and turn through `CODEX_THREAD_ID`/`CODEX_TURN_ID`, or explicit `--source-session`
and `--source-turn`. The command does not fabricate them or substitute a backend
thread for an App task. Keep the same operation ID after uncertain delivery;
changing it can create another task. `--effort` is optional and must appear in
the selected model's advertised reasoning capabilities; it applies to the first
turn. An unknown or unsupported value is rejected before provisioning. A project
may explicitly select `--environment worktree` and, when requested,
`--starting-state working-tree` or `--starting-state branch --branch REF`
with optional `--on-missing error|create-branch`. A projectless task can use
`--directory-name NAME`. These flags do not accept arbitrary cwd or permission
overrides. Runtime `providerCreation` availability is
required. Provider/model/Fast flags can be omitted to use the profile creation
defaults. Stable operation replay keeps its original result even after defaults change. Native Codex creation tools remain preferred without a provider override.

## Shared model services

```sh
cordisx models services list
cordisx models services save --input-file /absolute/private/request.json
```

The save request is `{expectedRevision, services}` using the revision from `list`
and the existing [model-service store](shared-model-services.md). It replaces
declared model services; preserve unrelated service declarations. Gateway
providers are retained by the store. API keys and fixed header values are
write-only; reads expose credential status and header names. Supply secrets in a
private JSON file or pipe JSON with `--input-file -`. Saving applies after restart,
as reported by `applies: app-restart`, and does not rotate a running connection.

## MCP and Channel consumers

The launch-owned MCP catalog adds `codex_capabilities`, `codex_chat_settings`,
`codex_chat_settings_set`, `codex_chat_defaults`, `codex_chat_defaults_set`,
`model_services_read` and `model_services_save`. Existing provider tools are
retained. Additional tools are `codex_model_defaults`, `codex_model_defaults_set`,
`codex_chat_fast`, `codex_chat_fast_set`, `codex_chat_project` and
`codex_chat_project_set`. Omitting their chat target means the calling chat, never global defaults.

Channel-originated requests retain the real incoming source, context and field
permissions. Changing from a Channel command to a generic Codex command does not
grant profile or model-service administration. CLI callers pass their existing
`--context` token. Missing, mismatched or expired source context cannot fall through
to ordinary local-user mutation. Continue using Channel commands for its approval
workflow and source-scoped task configuration.

In [service mode](standalone-services.md), shared model-service commands and
creation defaults work without Channel or Desktop. Without a backend catalog,
model-default writes report `validation: deferred-until-creation`; actual creation
validates the selection before dispatch. Session operations require
an existing headless Codex backend, currently started by the enabled Channel
consumer. That backend supplies its actual catalog and existing-session settings;
Fast uses the same backend settings interface. Provider-aware App task creation
and sidebar project switching remain unavailable.
An idle loaded headless chat's model change is confirmed by a fresh native
settings event. Older backends without that event retain the existing resume
readback path; missing confirmation is reported as uncertain.

## Exact active-turn control

The CLI exposes turn status and exact-turn steering on a compatible running
Desktop Host. Specify the target explicitly and supply a distinct source chat
with `--source-session` or `CODEX_THREAD_ID`. The source is the caller's actual
conversation, not a newly invented identity. Select a profile with `--profile`
when necessary.

```sh
cordisx codex chats turn-status --session TARGET_SESSION --source-session SOURCE_SESSION
cordisx codex chats steer --session TARGET_SESSION --turn ACTIVE_TURN --source-session SOURCE_SESSION --operation UNIQUE_ID --message 'Revised instruction'
cordisx codex chats turn-status --session TARGET_SESSION --turn ACTIVE_TURN --source-session SOURCE_SESSION
```

The first command returns `active` and its exact `turnId`, `idle`, or an
unavailable/rejected result. A missing or unloaded target can be unavailable;
an idle or changed turn rejects steering. The Host checks the target again
before dispatch and uses the native expected-turn guard, so a race never falls
back to a queue or a new turn. Inspect the resulting JSON and exit status.
`accepted` means the native request was acknowledged; inspect the target's
conversation or downstream input to confirm receipt and action separately.
`reconciliation-required` or a lost RPC result leaves the effect uncertain:
inspect the target before deciding whether to retry. Never retry blindly.

To verify receipt, inspect the target conversation and exact turn. If the MCP
session tools are available, call `session_read` with the following arguments,
following pagination if necessary:

```json
{
  "runtime": "codex",
  "sessionId": "TARGET_SESSION",
  "view": "turns",
  "params": { "limit": 10, "itemsView": "full", "sortDirection": "desc" }
}
```

Locate `ACTIVE_TURN` and, if the backend exposes them, the delegated source
marker and message. Observing both in that turn, or observing the message in
its downstream model input, confirms receipt; it does not show that the agent
acted on it. If history or events are incomplete, the absence of a record does
not prove non-delivery. Turn status alone indicates state, not receipt.

For troubleshooting, `CODEX_RUNTIME_NOT_RUNNING` means no management endpoint
was found for the selected profile; check the intended Host and profile.
`CODEX_RPC_RESULT_UNKNOWN` after a steer leaves its effect uncertain.
`session-state-changed` can mean the turn changed or its state was unavailable;
`turn-changed` means the specified turn is no longer active. Read the target
status again. `operation-id-conflict` means the ID was used for a different
request or source. Source and Channel rejections require resolving the caller
or target authority; changing a source label does not grant permission. An
unavailable session or turn does not prove the target exists or was loaded.

The CLI and unified MCP `send` share the Host's in-memory operation ledger. You
may reuse an operation ID within the same Host process only if the request and
source are identical; any different request using that ID is rejected. Receipts
do not survive a Host restart. Status and steer preserve the local source and
Channel guards, and neither creates nor resumes a session. Message arguments
may be visible in shell history and process listings. An older running Host may
not support these CLI operations even if a newer CLI is installed.

Use `session_read` with `view: turn-status` to inspect the current native turn or a known turn ID. Live control requires a loaded local Codex Desktop session; Claude, AGY, DSH, Channel-managed targets, and headless service mode are unavailable. When the native backend can read an unloaded session, a known turn ID can be inspected without loading it.

When acting on an explicit user request, read the target's status first. The source conversation must be known and distinct from the target. If the target has an active turn, pass its exact turn ID and a unique operation ID to the appropriate tool:

- **`session_send` with `mode: steer`**: Appends the requested input to the specified turn with a separate agent-delegated source label and operation ID. An `accepted` result confirms native acknowledgement only; it does not confirm that the agent acted on the input. Steering never falls back to starting a new turn.
- **`session_interrupt`**: Requests cancellation of the specified turn and reports `interrupted` only after reading back that terminal state. A turn may still finish on its own, and work already dispatched may have side effects. If the result is `reconciliation-required`, read the same turn ID before deciding how to proceed; do not automatically replay the operation.

Operation IDs are deduplicated in memory for the lifetime of the Host process and are not durable across restarts. The launch refuses new control operations after 1,024 IDs rather than evicting a receipt and silently allowing a duplicate. After a lost acknowledgement or a Host restart, inspect the conversation and its source label before deciding whether to retry; the absence of a label is not proof that an effect did not occur.

These controls reject Channel-origin callers and Channel-managed targets. Caller metadata and the owner-only local socket serve as local trust boundaries, not operating-system isolation from other processes running as the same user. The source label is not cryptographic proof of human authorization.

## Unified session tools

The same MCP server also exposes `session_list`, `session_read`, `session_watch`,
`session_create`, `session_update`, `session_manage`, `session_send`,
`session_interrupt`, and `session_requests`. The earlier tool names remain
available. Check `codex_capabilities.unifiedSessions` before use: these unified
operations use the local Codex connection and can also manage eligible Claude
Code, AGY and DSH sessions created by these tools. An authorized Channel Agent
can also create and manage its own separate Codex task; it cannot use this
scope to control arbitrary existing Channel-bound sessions. In headless mode,
the Host exposes source-scoped session MCP tools to Codex threads and ACP
sessions. After a Host restart and native resume, existing Codex threads can
discover those MCP tools without rewriting their histories. Newly created
Codex Channel threads may additionally receive `cordisx_session_*` dynamic
tools when the native app-server advertises the required experimental schema.

For a Channel-owned Codex task, call `session_create` with `runtime: "codex"`,
`kind: "task"`, `params.prompt` and an authorized `params.projectId`; compatible
provider and model selections can be inherited or supplied explicitly. The
owning Channel actor can list, read and watch its sessions, send text, interrupt
an exact turn, answer pending requests, and use supported resume, rename,
archive, unarchive, compact, revert and delete operations. Native support varies
by installed version. Channel-scoped `session_update`, fork, and empty native
creation are unavailable. Each answer requires a unique `operationId` and a
decision explicitly supplied by the user. `submitted` means the answer was
handed off, not that the target turn finished. An unconfirmed mutation is not
replayed, and later target mutations are blocked pending reconciliation. There
is currently no automatic reset of an uncertain target.

The project must already be registered and authorized. Select a separate
project or worktree when workspace isolation is required; creating an
independent session does not create a worktree or provide blind evaluation.
For a Codex source, the Host applies the independently observed approval choice
and a writable sandbox restricted to the selected project roots and, where
configured, the CordisX management mailbox. A Channel ACP source uses
on-request approval. These settings do not guarantee read isolation.
Authorization and the selected project are rechecked before effects, but
already submitted requests cannot be atomically withdrawn, and the ownership
scope is not isolation from other processes under the same UID.

External sessions support listing, reading bounded user and final assistant
text, watching live events, creating task sessions, sending new text turns,
requesting cancellation, reading or answering native approval options, and
selecting compatible providers and models. Claude sessions can also change an
advertised and confirmed effort with `session_update`, `action: "settings"`,
and `params.effort`. Unsupported actions return an unavailable result. Create
with `kind: task` and `params.prompt`, optionally specifying `projectId`,
`providerId`, `model`, and, for Claude, `effort`; omitted values inherit from
the source when they are known and compatible. A separate runtime session does
not copy native history. It receives a reference and instructions for reading
authorized earlier history; the Channel input history is a partial projection.

For a Codex source, creating an external session requires an independently
observed full-access, approval-never source turn. Restricted or unverified
execution settings, unsupported reasoning effort, Fast and plan mode are
rejected rather than silently weakened. An inherited project must still resolve
to the source working directory. A Channel ACP
source uses its explicitly configured `runtime-managed` policy. Channel-origin
operations recheck the actual source actor, active turn, selected project and
field grants for runtime, provider, model and project, plus effort when selected.
The associated Channel
tools remain usable only while the source turn is authorized. These checks do
not provide operating-system isolation between processes running as the same
user, and an already submitted request cannot be atomically withdrawn.

External session records and their bounded text history are owned by this Host
profile. `historyComplete: false` means that tools, attachments and other
native items are not represented. Native ACP approval responses use
`result: {"outcome":{"outcome":"selected","optionId":"..."}}` with an option
actually offered by the pending request, or `{"outcome":{"outcome":"cancelled"}}`.
Relay only an answer the user supplied in the calling conversation. A submitted
cancellation or approval is not proof that the runtime has finished processing it.

Native operations accept the selected App Server method's parameters in
`params`, including pagination, input, model, execution and optional protocol
fields. The target `sessionId` must match any `threadId` in `params`. The native
server validates parameter values against the
[Codex App Server protocol](https://developers.openai.com/codex/app-server/)
and may reject fields
unsupported by its version or experimental-capability settings. `session_create`
with `kind: task` uses CordisX's registered provider-aware task creation;
`kind: native` uses `thread/start` and does not promise Desktop sidebar
registration. Native creation uses the profile's creation defaults, falling
back to the calling session's provider and model when needed. Explicit
non-OpenAI providers must exist in the admitted CordisX
catalog and use a Host-managed credential binding. Provider-routing entries in
native `config` are reserved; select the provider and model through their
dedicated parameters instead.

`session_read` includes native thread, turn, item and goal views as well as
CordisX execution, Fast, project and creation-default views. `session_update`
routes provider, execution, Fast, project and default changes through the
existing authorities and revision checks; it also exposes native settings and
goal changes. The native `settings` and `turn-settings` operations depend on
the backend's experimental support. A saved setting is not proof it has already
applied to a running turn.

`session_manage` supports native resume, fork, rename, archive, unarchive,
compaction, history revert and deletion. Reverting conversation history does
not revert files; deletion is permanent. `session_send` starts an idle loaded
session's next turn or steers the exact named active turn. It preserves the
native input array and prefixes a separate agent-delegated source marker.
`session_interrupt` requests cancellation of the exact turn. These operations
do not silently resume a target or automatically retry an uncertain effect.
Mutations use launch-scoped operation IDs; inspect the session after an
uncertain result or a Host restart before deciding whether to retry.

`session_watch` returns bounded events and a cursor for the current native
connection rather than a durable replay log. Its `gap` flag reports missed
buffered events or a connection change. Events project documented status and
progress fields; use `session_read` for full native items. `session_requests`
lists pending native questions, command/file approvals, permission requests and
MCP elicitations. When the user explicitly provides an answer or decision in
the calling conversation, use `session_requests` (`respond`) to relay that
exact response to the target session and pending request. Do not invent an
approval or request a second MCP confirmation. The target, pending reference
and native result are checked, and a replaced or expired request cannot be
answered. `submitted` means the response was sent to the native connection;
check its subsequent state when confirmation of resolution is needed. Do not
automatically retry a `reconciliation-required` result. Channel source
restrictions and the local same-user trust boundary described above still
apply; caller metadata does not prove that a human authorized a particular
answer.

## Validation boundaries

Focused checks execute the compiled CLI through the authenticated management
socket, the real settings/model-service stores, the MCP stdio subprocess and the
production service owner. They cover session/default isolation, next-turn routing,
Channel context/permission guards, revision conflicts, stale/closed runtime state
and secret-free readback. Native Desktop project changes, first-provider inference
and live model execution require separate native evidence; these checks do not
establish those paths or imply publication/installation.
A temporary, isolated Codex CLI `0.149.1` app-server also confirmed creation of an
empty chat and a model change through the native settings notification, without
starting a model turn. This is headless protocol evidence, not Desktop UI evidence.
The supplemental defaults/Fast verification used the production headless authority:
provider/model creation defaults applied, Fast enable/disable both received native
confirmation, and cwd plus workspace-write roots were read back after settings
update. Native normalizes the cwd root out of `writableRoots` and reports a cleared
tier as `default`. Resume alone did not apply directory overrides to a loaded chat;
the project mutation uses settings update and confirms membership separately.
Channel-specific checks also exercise compiled CLI requests through the source
guard, persisted human approval and idle application of Fast/project settings.
A fixture app-server behind the production authenticated intermediary confirms
project resolution, native tool metadata, membership-before-turn ordering and
strict turn roots. The isolated real CLI confirmed Channel Fast enable/disable
and headless project unavailability without a configured workspace. The intermediary fixture does not
establish real Desktop sidebar behavior.
