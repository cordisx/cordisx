# Channel runtime handoff

A Channel user can ask to continue the current task with Codex, Claude Code,
AGY or DSH. The Host creates a new native session; it does not transfer the
source runtime's native session. The original session, unrelated bindings and
the CordisX default runtime are retained.

## Request a switch

Use an addressed message in the existing Channel conversation, for example:

```text
/runtime agy --model "Gemini Neon"
/runtime dsh --provider provider-id --model model-id --project project-id
/runtime status
```

`--target` chooses a source session when several delivery bindings exist.
`--effort` and `--fast true|false` request those settings where the destination
runtime and the user's existing field grants support them.
Model IDs and labels are resolved against the selected runtime's admitted
catalog. If the model is omitted, the Host requires one unambiguous provider
default. An ambiguous or unavailable selection is reported; the Host does not
choose another provider silently. The selected provider, model, project and
runtime remain subject to the incoming user's Channel field and value grants.
External runtimes also require the profile's existing `runtime-managed` choice
and an authorized project.

To use the Host user's signed-in AGY account rather than a configured gateway,
select `--provider native:agy`. Models are read from the actual ACP session;
if login or discovery is unavailable, that provider is not offered. See the
[Channel CLI guide](channel-cli.md) for account sharing and failure boundaries.

An Agent receiving an explicit request such as “switch to AGY and Gemini Neon”
can call `channel_runtime_switch` with `settings` and an optional concise task
`summary`. Omit a model the user did not specify. An accepted response means
the request is queued, not that the destination is already active; the Agent
should end its current turn. The Host verifies the original incoming request
and permissions independently. `channel_runtime_switch_status` and `/runtime
status [operation-id]` read the requesting user's current result.

For a natural-language request that names a project, the Host resolves a unique
name or an explicit project ID against the current project directory. The sender
must also have permission to select it. The Host rechecks the selection before
handoff; if the name or target is unclear, clarify the project name or ID.

Existing sessions without the new dynamic tool can use the configured Channel
CLI shown in their current turn: `runtime-switch` with the same `settings` and
`summary` JSON and the current `--context`. The corresponding
`runtime-switch-status` operation reads the result in the same scope.

## Handoff and status

The Host waits for earlier source work to settle. Later inputs for this binding
remain queued. It prepares and checks an idle destination, changes the binding,
then submits the handoff. Once the Host accepts the target turn for dispatch, queued inputs use
the new binding. A supplied summary is background data; otherwise the target
receives a reference to the source and can consult authorized Channel history.
An existing checkpoint is not sent implicitly. A reference does not grant access
to the source's native transcript. If the source cannot be confirmed idle, the handoff waits
instead of assuming its effects have stopped.

The new session can call `channel_runtime_switch_history` with `{ "limit": 8 }`,
or the configured Channel CLI operation `runtime-switch-history` with the active
`--context`, to read confirmed exchanges from the immediately preceding session.
Pass `nextBeforeSequence` back as `beforeSequence` for older pages. The result is
limited to the same sender and binding and contains only text with a positively
acknowledged reply; it reports clipping and does not include other senders,
attachments, unconfirmed deliveries or native tool output. An empty page can
still have a continuation. An unavailable account, changed policy or task
configuration makes the read unavailable. This is not a complete native transcript.

When configured reactions are enabled and the transport supports them, the
initiating message shows received, switching, confirmed, failed or uncertain
status. The usual received, processing and stopped emoji settings are honored;
`CrossMark` indicates failure and `OneSecond` indicates an uncertain result.
The completion reaction means the destination binding is active and the Host
accepted the first turn for dispatch. It does not prove that the runtime or
model accepted the prompt or that the delegated task has finished. A reaction failure
does not cause the switch to be repeated or decide its result.

Runtime permissions and sandboxes are not universally equivalent. A new
external session uses its own runtime permission model; Codex settings cannot
silently be treated as an ACP sandbox. Unsupported Fast or effort settings,
missing project authority and unavailable runtimes stop the handoff. Read the
[Channel CLI guide](channel-cli.md) for runtime prerequisites and grants.

The first saved switch record upgrades the Channel store to schema version 6.
Older Hosts reject that store. A crash during an effect is marked uncertain;
the Host retains the source and any recorded destination, blocks affected
queued inputs and does not replay the effect automatically. Inspect the status
and actual destination before deciding how to recover. Do not overwrite newer
messages or unresolved receipts with an older snapshot.

When local execution configuration explicitly selects full access for a new
Codex target, the Host verifies the selected project and the actual native
permissions before associating the session. Full access is unrestricted; the
project directory identifies the task and is not a filesystem sandbox. The
association uses chat-configuration schema version 3, which older Hosts reject.
Preserve unresolved records and resolve them before downgrading or retrying.
This authorization is scoped to the created target; it is not automatically
copied to a separate continuation session.

During a new Codex target's project confirmation, its chat-configuration store
uses schema version 2 until the association is verified. If confirmation is
interrupted, the pending record remains visible, and resume and new turns for
that target are blocked rather than replayed. Older Hosts reject that pending
store; retain it and resolve the unknown association before a downgrade.
