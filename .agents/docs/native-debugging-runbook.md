# Native debugging and recovery

Maintainer guidance for an isolated CordisX development instance. Choose the
checks that resolve the observed failure; this is not an additional delivery
gate. The September 2026 incidents included experimental Shell and CLI
candidates, so their fixes are not assertions about a published release.

## Debug the Codex App with CordisX CDP

When debugging the Codex App, use the authorized CordisX CDP/debug channel rather
than Codex Computer Use (CUA). This restriction applies only to debugging the
Codex App and does not prohibit Computer Use for unrelated applications or tasks.
Before attaching,
identify the intended CordisX launch, loaded build, data/profile mode and its
launcher-owned loopback debug target; an open port alone does not identify the
correct instance. The [tool selection boundary](../../skills/cordisx-plugin-development/references/live-plugin-development.md#choose-debugging-tools-before-accessing-the-host)
also covers permissions: CDP cannot bypass a denial that applies to the target
or action. A tool-specific limitation alone does not prohibit an independently
authorized CordisX debug path. The repository's
[live-smoke CDP client](../../packages/cli/scripts/live-smoke/cdp-client.mjs)
provides `connectLiveSmokeCdp(port)` for the native page, input and evaluation;
verify the launch and target independently before using it.

For a realistic preview, reuse an appropriate authorized instance or make a
private copy of the needed configuration, authentication and plugin state. Do
not substitute an empty profile for a configured-provider failure. Keep the
user's running instance and original data unchanged. In an independent preview
that does not need Channel, disable the Channel plugin and its consumers before
launch, and verify that no unwanted receivers or background jobs are active;
disabling copied connections alone may leave the Channel consumer running. If
Channel is under test, isolate its test account and consumers instead of
duplicating a live receiver. Do not expose copied credentials or use actual
pending user messages as test data.

Exercise the reported sequence with synthetic inputs: a successful first send
does not establish that a follow-up, queued message or retry works. A queue may
be the result of an earlier failed send, so trace the sequence together and
distinguish the initial failure from any subsequent retry failure. Preserve real
pending or uncertain operations; do not replay them without authorization and
evidence that doing so is safe. Record the actual build, target, interaction and
result, then stop and clean up only the preview resources owned by the test.

## Identify the launch and the first failing stage

The same installed App executable can serve multiple launches with distinct
Chromium profiles and debug ports. Account isolation is separate: `shared`
retains the real `HOME` and `CODEX_HOME`, whereas `host-isolated` selects a
separate Host home. An independent Chromium profile alone does not isolate
accounts. Follow [startup Q&A](startup-qa.md#what-is-the-difference-between-shared-and-host-isolated)
and the [launcher reference](launcher-runtime.md); do not patch the App.

Compare the effective executable, data mode, profile, CordisX home, project
config and loaded entry with the known working launch. A different working
tree can change a local plugin source identity. Source edits do not update a
launcher using old `dist`; identify which artifact is executing before retrying.

Separate process launch, initial native document/preload readiness, bootstrap,
Vite graph, plugin activation, visible contribution and user interaction.
`ERR_FAILED (-2)` during reload can be an aborted initial document load; it is
not evidence by itself of an account or Room failure. The
[Vite lifecycle reference](vite-native-development.md#native-policy-and-cleanup)
explains initial-document ordering and bootstrap acknowledgement. Inspect the
first failed stage instead of changing data mode, reload strategy and plugin
code together. Fresh-home template hydration can expose generation ordering
that an existing home hides; repair the ordering, not the stale-principal check.

For production Host graphs, the launch-owned manifest retries within the
existing renderer-injection deadline (60 seconds by default), without a separate
10-second cutoff. The deadline is not reset after the manifest succeeds, and
HTTP errors, invalid manifests, module imports and activation failures are not
replayed. Native document readiness does not prove that the application's
network policy has finished initializing. An `other / ERR_BLOCKED_BY_CLIENT`
result identifies a canceled network request, not a specific policy state or
cause. Preserve explicit network restrictions; a successful retry is recovery,
not proof of the original failure's cause.

A `renderer ready` log proves that startup stage only. Check that the expected
route/contribution exists and its relevant interaction works before calling the
result usable. For CordisX-launched Codex App debugging, follow the skill's
[tool selection and permission boundary](../../skills/cordisx-plugin-development/references/live-plugin-development.md#choose-debugging-tools-before-accessing-the-host):
use CordisX launch, injection, logs, permission diagnostics and authorized
CDP/debug mechanisms instead of Codex Computer Use/CUA. That workflow distinguishes
a tool-specific limitation from a denial of the target action and does not
permit bypassing an applicable restriction. A permitted headless integration
harness has its own evidence scope.

## Diagnose an interrupted native Send

Check the running desktop's version and PID with `cordisx status codex default --json`. The CLI version on `PATH` may differ. Inspect the affected conversation with `cordisx logs codex default --thread <thread-id> --json`. Compare the renderer's `composer-submit` and `submission-prepare` against the intermediary's `model-issued`, acceptance, and completion. Host preparation establishes a precondition, while the intermediary records dispatch separately. On builds that propagate the diagnostic request reference, the composer and Host preparation share `requestRef`. The intermediary assigns its own `requestRef`, and for a validated, marked dispatch it also records `preparationRef` matching the prepared request. Unmarked sends and older builds may lack this link. Never infer pairing from timing alone.

For a delegated send, query the caller or requested target with `cordisx logs codex default --thread <id> --json`. For the standalone service's MCP, use `cordisx logs --mode service codex default --thread <id> --json`. In `delegated-send-stage`, each invocation receives a new `requestRef`. The hash `operationRef`, `method`, `sourceThreadRef`, and `targetThreadRef` identify same-tool replays. A target-observed event records `providerRef` only after the target read returns a provider. App and service journals describe their respective owners.

The final outcome and fixed `reason` or `errorCode` describe different events.

- `bridge-unavailable` without a bridge request records an unavailable route.
- A lost reply after `bridge-request` can leave delivery unknown.
- `native-request` marks an attempted RPC.
- An accepted receipt records only acceptance.

Reconcile uncertain delivery against the target history before any new submission. Absent or truncated journal evidence cannot establish non-delivery, and diagnostic references grant no authority.

Builds with structured send diagnostics record a `submission-refusal` on the same renderer request reference, and the notification and journal share a common code. `CX-SEND-INTENT` can also carry a fixed structural outcome, such as `prompt-override`, `queue-edit`, or `thread-identity-mismatch`. No prompt, replacement text, or credential belongs in that field. Older builds may report only `method=unknown`, which covers multiple input shapes and cannot identify a specific one retrospectively.

| Code                                   | What to check                                                                                                                                                                    |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CX-SEND-BUSY`, `CX-SEND-READ-TIMEOUT` | Let the active operation or catalog read settle before another attempt.                                                                                                          |
| `CX-SEND-PROJECTION`, `CX-SEND-SYNC`   | Check whether the current thread and its model selection have finished loading and synchronizing.                                                                                |
| `CX-SEND-SCOPE`, `CX-SEND-MODEL`       | Recheck the active thread, input, and selected model or effort.                                                                                                                  |
| `CX-SEND-CONTROLS`                     | Check the native composer model, reasoning effort and service tier. The Host could not read the selection or observed it change.                                                 |
| `CX-SEND-ADMISSION`, `CX-SEND-INTENT`  | Confirm that the current input uses a supported submit action. Each send requires its own current grant.                                                                         |
| `CX-SEND-PROVIDER`, `CX-SEND-SWITCH`   | Inspect provider preparation or the requested switch, and preserve the draft when the target cannot be used.                                                                     |
| `CX-SEND-CONFIRM`, `CX-SEND-UNKNOWN`   | Reconcile the native history and current selection before retrying. Do not replay automatically.                                                                                 |
| `CX-SEND-EXACT-AUTH`                   | The intermediary refused an unmarked request before dispatch. An authorized native composer can obtain a grant for one specific send.                                            |
| `CX-SEND-IMAGE`                        | The image request was refused before dispatch because the selected model explicitly does not support images, or because the current target and capability could not be verified. |

A missing capability declaration on a uniquely identified model is treated as unknown and permits a user-initiated attempt. Inspect request-correlated diagnostics without collecting message text or image bytes. An allowed attempt establishes neither that the upstream accepted the image nor that the model understood it. If delivery is uncertain, reconcile the target before retrying.

In builds containing the attached-owner recovery candidate, recognized native settings observations for an existing settings record are marked unconfirmed when the settings owner is unavailable; their values are not replayed as authoritative changes. If a saved execution setting conflicts with an unconfirmed native observation and their order cannot be established, `CX-SEND-EXECUTION-STATE` indicates a pre-dispatch refusal: the original input was not dispatched. Check the actual running build and preserve any draft. Do not infer that other errors or unknown outcomes were not sent. Automatic reconciliation and real Desktop validation remain incomplete.

Candidate compatibility: The v1 settings record retains `appliedRevision` and adds `verifiedAppliedRevision` only after a matching recorded native readback. Legacy records are read without rewriting their contents. A legacy `applied`, `submitted`, or `unknown` record without proof cannot be confirmed by an old matching snapshot; a fresh, complete native readback is required. While the previous implementation can read the extra field, it does not enforce its confirmation semantics, so downgrading does not preserve this protection. Do not infer that an uncertain native outcome was not dispatched.

Candidate behavior: after an authenticated fence-v1 peer disconnects, any prepared-only capture is abandoned once its in-flight control calls finish, without being delayed by unrelated stuck captures. Captures are bound to a single connection; a new connection, even with the same reported process identity, cannot release or reuse a detached pin. A detached pinned capture is not abandoned while its source process remains alive. Once that process is confirmed gone, recording the outcome as uncertain is retried if the settings owner is temporarily unavailable, and the owner preserves that intent until the result is durable. The per-thread capture limit and its remaining constraints are detailed below. Same-process pinned recovery and actual Desktop GUI behavior remain unverified. See [native-execution-peer-captures](../../packages/cli/src/launcher/native-execution-peer-captures.ts).

Candidate behavior: For an existing thread, a durable, payload-free intent is written before a `turn/start` or `thread/resume` execution write. After an unexpected owner death, a subsequent owner records an unknown result once the recorded process is confirmed gone. A normal owner close marks unresolved pinned operations as unknown. An unverified identity or malformed intent is surfaced as unknown only for its identifiable thread. A confirmed result or an explicitly abandoned pre-write operation removes the intent. A separate intent can preserve an unknown thread creation before a thread ID exists, but its result cannot be safely associated with a specific new thread or replayed automatically. Because older versions do not read this journal, downgrading removes this protection. See [chat-execution-dispatch-journal](../../packages/cli/src/launcher/chat-execution-dispatch-journal.ts).

If persisting or syncing an unknown execution result fails, the same owner retains the capture and its durable intent. Retrying that unknown-result operation records unknown under the affected thread lock before retiring the intent; repeating it after success is a no-op. An unknown result does not prove the native request was not written. If the filesystem cannot record the failure, a different live owner cannot distinguish that failure from an ordinary in-flight intent using the journal alone.

If the filesystem reports that hard links are unsupported, the execution intent journal falls back to exclusive file creation and synchronizes both the file and its parent directory before dispatch. Existing files are never replaced, and permission, capacity, or other errors continue to fail. Any partial file left by a crash or write failure is treated as an unknown outcome for that operation. Before classifying an apparently partial thread intent as corrupt, a reader must acquire the thread lock and recheck it.

Execution captures and in-flight preparations are capped at 128 per known thread rather than sharing a global limit, while independent new-thread creations without thread IDs do not share that per-thread quota. Pending or uncertain captures remain bound to their own operations and are not replayed. A send reads a disk snapshot without waiting for an unrelated local records write, then rechecks the target under its own thread lock before native dispatch. The in-memory total still grows with the number of distinct active threads and creations. The shared records file must remain readable, and native dispatch can still enumerate journal filenames.

Candidate behavior: Unified session operations using profile-scoped storage write a private intent before invoking an effect. A prepared intent from a confirmed-dead owner may be reclaimed because no mutating native effect was invoked; send and fresh-send may have already run read-only preflight. A dispatching intent may have reached the target and is retained as unknown; do not replay it automatically or associate it with a thread based on matching text. Fingerprints rely on a separate, profile-private HMAC key, and losing this key leaves existing operations unconfirmed. Definite outcomes are eligible for cleanup after 30 days, whereas unknown outcomes are retained. Repeating a completed operation later may require reconciliation because the full result is not stored. This does not provide durable recovery for ordinary Desktop or external `codex_app` requests, nor for configurations without profile-scoped storage. Older versions ignore this journal. See [session-operation-store](../../packages/cli/src/launcher/session-operation-store.ts).

For `send` and `fresh-send`, the intent remains `prepared` during read-only preflight, and the Host records `dispatching` before invoking the native turn request. A confirmed dead owner during preflight may be recovered, whereas a crash after the `dispatching` record remains `unknown` even if the native transport has not yet written. Other operations retain their existing conservative boundary.

For `send_message`, provide and retain an `operationId` before sending. If the Host generates the ID and the caller disconnects before receiving it, a subsequent request cannot be safely correlated by message text. After a receipt is evicted or the Host restarts, check the target history instead of automatically resending an unconfirmed operation. Operations started before this journal existed have no durable record in it, so their outcome must be checked before retrying.

Accepted and rejected records may be removed after 30 days. Once removed, the same `operationId` can execute again, so deduplication is not guaranteed indefinitely. Records with unknown outcomes are not removed by this retention policy.

Candidate same-owner delegated witness capacity is scoped per target rather than shared globally, so active entries may grow with the number of targets. The existing 90-second evidence expiry can still make a delayed request unavailable; however, expiry does not establish whether an operation finished or was not dispatched, and it must not trigger automatic replay. Unknown operation outcomes remain in the separate durable journal.

**Proposed owner ordering; not implemented:** Give the settings owner a versioned operation journal shared by the service and attached app. Under the same per-thread ordering mechanism, record each explicit Host settings change and each identifiable native settings update before its native write. Bind each entry to its thread and changed dimensions, preserve its source and outcome (success, refusal, or unknown), and exclude message text and attachments. Hold the lock only through the native write, and never replay an unknown outcome. An older native response or event must not override a later explicit setting; a notification lacking a trustworthy operation identity or a versioned snapshot cannot establish order on its own. When no Host setting is pending, preserve the native request; other unresolved conflicts require an accurate recovery state. Verify actual Desktop paths, restart, disconnection, interleaving, and permissions before delivery. This proposal does not establish that every native settings change is visible as an update request. In the tested bundled app-server, `thread/settings/update` required an experimental handshake, and its `thread/settings/updated` notification carried no request identifier or revision. The current observation and attached-owner paths are [native-chat-control](../../packages/cli/assets/launcher/native-chat-control.mjs) and [attached-execution-control](../../packages/cli/src/cli/attached-execution-control.ts).

For a direct Desktop steer on a currently bound managed service, the Host also
checks the active turn, owner scope and current provider lease before writing.
`CX-SEND-SCOPE` can indicate that one of those checks was unavailable. A native
`clientUserMessageId`, when supplied, is fenced for the active turn in this
intermediary; requests without one are correlated only by their JSON-RPC ID on
the current connection. This is not a durable receipt across reconnects. After
an uncertain result, inspect the target turn and do not automatically replay.

Execution-settings capture journals a `thread/start` without message contents
before the native write occurs. Until the response supplies a thread ID, the creation intent is
not associated with any thread. If the owner exits or the outcome is uncertain,
preserve the intent as unknown without replaying it or inferring a thread from
timestamps or text. Other threads and new creations remain available, and a
definite pre-write rejection can be abandoned. If the creation intent cannot
be durably written, the native write is not performed. The Host journal's
`unresolvedCreations()` method exposes payload-free status to diagnostics; it
does not establish which thread was created or provide a public CLI command.

When closing the native execution owner, the Host waits for pending disk writes to complete for each capture. Accepted results retain their turn identity. If no result can be confirmed, the Host stores an unknown outcome. If a storage failure occurs, the durable dispatch intent remains available for recovery. Subsequent shutdown steps still close the control socket, native CLI entry, and model bindings. Inspect the persisted outcome before considering a retry.

When a focus-driven read starts during ordinary send preparation, the renderer
waits up to two seconds for the read and checks the current selection with the
Host. The original preparation permits one send if the thread, composer,
controls, selection revision and target still match. Failed verification
cancels an unused token. Exercise both read orderings, before and after
preparation. Older logs that recorded only preparation and composer failure
cannot identify the ordering.

Exercise first and subsequent sends in an isolated App. Compare a normal click against the matching user item and native turn. The [agent bridge guide](shared-model-services.md#service-attached-codex-messages) covers cross-session callers. A ready debug socket can coexist with a hidden composer or a locked desktop. Verify window visibility and the target before an input action. An input event alone cannot confirm delivery. Preserve the draft and receipt if delivery is uncertain.

For a cross-chat tool, inspect the existing `integration_status` operation. A missing bridge binding, an unmarked RPC refusal, and a renderer preflight failure occur at distinct boundaries. Starting another provider or changing a stored grant cannot supply a missing per-request authorization. A service-attached desktop may expose model selection without owning the legacy agent bridge.

## Fast path to a user-testable native Host

First confirm whether the requested result is the native Codex Host or the Web
Playground. The Playground is appropriate for fixture and extension-surface
work, but an HTTP `200` or rendered shell does not demonstrate native accounts,
providers, models or submission controls. Do not substitute a fixture with an
empty `providers` array for a request to exercise the user's configured Host.

Reuse a healthy target development instance when possible. Otherwise, identify
the intended source commit and working directory, then reuse its installed
dependencies, build output and native Vite cache. Prepare only an artifact that
is missing or older than its source; avoid repeating installation, the complete
build or unrelated checks merely to start a preview. The supported HMR path is
described in [Native Vite development](vite-native-development.md).

Before launch, set the intended `HOME`, `CODEX_HOME` and `CORDISX_HOME`
explicitly and use an absolute config path. Parse JSON and TOML with their
structured parsers to report provider and plugin IDs or counts without printing
credential values. A project `cordisx.config.json` selects a development
composition; it is not automatically the user's CordisX Home configuration.
Confirm the effective executable, config source, data mode, profile directory,
debug port and source identity before starting another Host.

Prefer `cordisx dev` when live source updates are required. During a cold native
Vite start, distinguish active dependency optimization from a proven stall and
bound the observation period without inventing an expected duration. If a
specific stage fails, preserve the launcher output and capture the failing
module URL, HTTP result or permission error when available. Do not generalize
one `Failed to fetch` into a permanent HMR limitation. When the user needs an
immediately usable window, the same source checkout's already-built CLI may be
used as a production-graph fallback; label it clearly as source-built but not
HMR-enabled.

Finish with the smallest real interaction that supports the claim. For model
UI work, distinguish a visible entry, an opened provider or model menu and an
operable reasoning slider. Verify each interaction that the result claims;
seeing the current reasoning label does not prove that the slider can change.
Do not change the selection or send a request unless authorized.
Keep pre-existing Hosts and unrelated applications running. Stop only failed or
superseded processes whose ownership was established for the current attempt,
and report the surviving launcher PID, Host PID, debug port, source commit,
configuration roots and evidence path.

## Keep a debug fix experienceable

Use the user's existing authorization for restart/HMR/candidate switches of the
target debug instance. Do not repeatedly pause for disposable drafts when that
tradeoff is already authorized. Preserve persistent data, explicit freezes and
non-target instances. Build replacement Host/CLI artifacts outside directories
watched by the current launch: writing watched output can hot-update it before
the candidate is ready and invalidate the run being observed.

After the switch, keep the reusable launch entry and effective config on the
working combination. Verify the loaded build and the repaired interaction; an
old script, dead launcher or unrelated visible window is not a delivered entry.
Use [the live-development skill](../../skills/cordisx-plugin-development/references/live-plugin-development.md)
for selecting the correct update boundary.

## Recover identity from authority, not live caches

Room persistence, durable Entity definitions, associated Session references and
live Session state answer different questions. Cold-start inspection should
read existing authorized Entity/owner data before deciding that an avatar or
associated conversation is unavailable. Keep history navigable without
creating a new Session or labeling an unknown runtime as active.

A Host-private Session-to-native-thread mapping needs a real access boundary:
caller authority, owner/source/profile scope and verified identity. Reserving a
document name alone is not protection if plugin CRUD can still access it.
Do not reconstruct SessionEvents from a mapping or let a second ledger compete
with the authoritative store. Before an authorized recovery write, re-read its
current revision; an old backup must not overwrite newer user data.

Present available conversations separately from reliable running state. Keep
internal IDs and `unloaded`/`unknown` mechanics in diagnostics, not competing
product lists. Absence from memory does not mean absence from storage.

A Session opened from a plugin page must not capture a hidden Manager as its
return destination. Manager return capture is available only while its modal
is open; otherwise Back returns to the existing plugin route without reopening
an old Manager detail. This is generic Host navigation behavior.

## Trace the affected UI path

A new Shell source version can register successfully while a composer version
gate still rejects it. The experimental v10 composer incident was fixed in
[24498833](https://github.com/cordisx/cordisx/commit/24498833a67952f408daf4bce108aed0a46ccf45).
Trace registration through mounted context, admission and submit for the
version being consumed; test that path and the relevant older branch rather
than inferring usability from registration tests. This is a module regression
lesson, not a requirement to test every historic version for every edit.

For native sidebar regressions, inspect the actual layout parent: moving a
group can lose ancestor padding/gap, and `display: contents` changes which
container owns layout. Compare selected and unselected hover actions, disclosure
size/motion and navigation selection. A stale native route can leave two items
selected; fix the adapter's route/state integration instead of clearing native
classes from plugin code. Use the real affected states for visual evidence.

Code location does not establish product ownership. Trace actual production
consumers and business semantics; several internal callers are not several
products. The Shell was introduced/extended in Host PRs
[#205](https://github.com/cordisx/cordisx/pull/205) and
[#222](https://github.com/cordisx/cordisx/pull/222), removed in
[#270](https://github.com/cordisx/cordisx/pull/270), then restored in
[#335](https://github.com/cordisx/cordisx/pull/335). That history does not settle
future ownership. [Chatroom #74](https://github.com/cordisx/plugin-chatroom/issues/74)
owns the proposed migration; this runbook does not implement it or authorize
removing the current experience.

## Native Vite notification ordering

`vite-development-watcher.ts` owns backend selection and listener startup
ordering; the main Vite module retains plugin graphs and replacement handling.

A successful module fetch is not evidence that its pending file-change event
was delivered. The native Vite integration records only an initial hash during
ordinary loading; only HMR processing advances the acknowledged file version.
Otherwise a request that loads new bytes before the queued change callback can
suppress its own generation replacement. Canonical plugin inputs are registered
before the initial watcher-ready epoch can complete, so an immediate edit after
startup is observed. On macOS the adapter selects Chokidar's `fs.watch` backend:
its FSEvents implementation can emit `ready` before asynchronously registering
the native watch, losing an edit after startup returns. A watcher-ready event
alone must not be treated as proof that this backend can receive the first edit.
The load-before-change regression test controls event
ordering on an isolated real Vite server; it does not add a timing sleep or a
second watcher/transport to the product.
