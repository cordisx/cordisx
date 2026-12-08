# Multi-provider Platform sessions

Status: implemented delivery architecture for provider-aware Platform routing
and the first CLIProxyAPI connection plugin. Normative plugin-visible changes
are owned by `cordisx-protocol`; implementation remains in this repository.

## Outcome and non-goals

CordisX will let one injected app manage sessions owned by multiple explicitly
configured provider connections. Model selection, session creation, catalog
queries, search, read, resume, control, persistence, and audit all route through
the same provider-aware identity. A model picker change by itself is not a
conforming implementation.

This work does not replace or impersonate the Codex Desktop current
connection. It does not overwrite native sidebar rows, switch a native Codex
session, expose `electronBridge`, expose an app-server transport, or label a
separately managed provider session as native. The existing `app`, `main`, and
`session.content` outlets remain unchanged; the CLIProxyAPI plugin uses the
existing page and route APIs.

CLIProxyAPI is a model gateway rather than a durable Codex conversation store.
The first connection therefore composes two independent parts:

1. CLIProxyAPI supplies a Responses-compatible model endpoint and model
   catalog.
2. A launcher-owned Codex app-server connection supplies agent-session
   persistence, history, search, resume, turns, approvals, and lifecycle for
   that provider only.

Every provider app-server has a private provider-specific `CODEX_HOME` below
the selected CordisX profile. It cannot read or mutate the native app's
conversation store. The process is an explicitly independent provider
connection, not a substitute for the Desktop current-connection adapter.

## Two connection planes

```text
native Codex Desktop current connection
        |
        +-- one current-connection adapter
            (honest unavailable/read-only/read-write status)

CordisX launcher Provider Fleet
        |
        +-- providerId: cliproxy-main
        |      +-- isolated Codex app-server
        |      +-- CLIProxyAPI Responses endpoint
        |
        +-- providerId: another-provider
               +-- independent adapter and persistence root
```

The Agent event runtime remains provider-neutral and owns only the current
connection ledger described by `cordisx.agent-events/v1`. Provider Fleet task
lifecycle is not relabeled as observed Agent events. A future bridge may retain
an explicit host-owned mapping from one Platform session reference to one
Agent session id, but neither side derives the other and plugins cannot supply
or override that mapping.

## Canonical identities

Provider ids are stable user-configuration ids, globally unique within one
CordisX profile, and validated before any process starts. Adapter-local ids are
never globally routable.

```ts
interface PlatformProviderRef {
  providerId: string
}

interface PlatformModelRef extends PlatformProviderRef {
  modelId: string
}

interface PlatformSessionRef extends PlatformProviderRef {
  remoteSessionId: string
}
```

The primary session key is exactly `(providerId, remoteSessionId)`. A canonical
serialization may be used as an internal map or cursor key, but public calls
carry the structured pair. Model identity is `(providerId, modelId)`.

Provider adapters receive only their local `remoteSessionId`. The fleet router
resolves `providerId`, verifies that the returned provider identity still
matches the requested adapter generation, and strips no identity on the way
back. Unknown, disabled, draining, or replaced providers fail closed. A new
adapter generation cannot silently take ownership of an already-running
operation.

Session summaries persist the complete reference. Search results, pagination
cursors, selected rows, route parameters, manager diagnostics, permission
requested scope, and audit entries retain that reference. Bare session ids are
allowed only inside one resolved adapter call.

## Platform API and routing

The existing `ctx.platform` service remains the permission-brokered public
surface. Its adapter becomes a fleet router with these rules:

- model listing returns provider-aware model references and may filter by one
  or more provider ids;
- session listing and search fan out only to authorized providers, then merge
  deterministic pages without discarding provider identity;
- read, resume, fork, archive, restore, delete, turn submission, steering, and
  interruption require a complete session reference;
- creation requires a complete model reference and returns a complete session
  reference before any initial turn is submitted;
- an initial-turn failure retains and returns the created provider-aware
  session;
- adapter status reports each configured provider independently and never
  upgrades unavailable current-connection facts because an external provider
  is healthy.

Permission scope adds structured session references while retaining provider
and cwd bounds. Permission audit records the last requested provider/session
reference, outcome, source-bound plugin identity, and adapter generation. The
renderer remains trusted local code, so this is cooperative API enforcement,
not process isolation.

## Launcher-private provider RPC

The launcher owns provider processes, environment-variable credential lookup,
timeouts, retry/cancellation, generation drain, and deterministic cleanup. A
token-bound, narrow CDP `Runtime.addBinding` request/response channel carries only validated
Platform operations and sanitized results. It follows the existing marketplace
binding pattern but has separate names, payload limits, request limits, and
abort ownership.

API keys, management API credentials, app-server JSON-RPC messages, child
process handles, provider configuration files, and raw streams never enter the
renderer. The renderer adapter receives only provider/model/session metadata,
normalized content, bounded diagnostics, and operation results. Direct binding
use is not a public plugin contract.

## CLIProxyAPI connection plugin

The first delivery packages a normal CordisX renderer plugin plus a
launcher-owned provider connection:

- the local composition declares a `cli-proxy-api` provider connection with a
  stable `providerId`, display name, base URL, and API-key environment-variable
  name;
- the launcher accepts HTTPS endpoints and loopback HTTP endpoints only;
- the provider speaks the Responses wire API; Chat Completions-only endpoints
  are rejected;
- the renderer plugin declares ordinary model/task/turn capabilities, appears
  with its canonical source in manager permission and runtime views, and uses
  `ctx.platform` rather than the private binding;
- the plugin contributes one existing sidebar navigation item, route, and
  `main` page for provider filter, model choice, session creation, merged
  session list, search, and session detail;
- disabling the plugin removes its UI and grants; disabling the connection
  drains and terminates the provider adapter without deleting its isolated
  persisted sessions.

The connection is not the CLIProxyAPI management API. Account login, account
pool mutation, quota administration, usage accounting, and starting or
upgrading the CLIProxyAPI binary are separate future capabilities.

## Dependency and PR boundaries

1. Architecture checkpoint in `cordisx`: this document plus architecture and
   development-plan links. It has no runtime behavior.
2. Protocol PR in `cordisx-protocol`: provider/model/session identity, list and
   search inputs, permission scope/audit rules, compatibility text, schemas,
   vectors, and conformance. It is based on Agent event protocol commit
   `e615572` and does not change Agent event identity or experimental adapter
   fields.
3. Host core PR in `cordisx`: provider-aware Platform types, Permission Broker
   scope/audit, fleet router, launcher-private RPC, Codex app-server client,
   configuration, lifecycle, tests, diagnostics, and broker authority.
4. Plugin/UI delivery in `cordisx/plugin-cli-proxy-api`: the CLIProxyAPI page
   and public provider adapter built only on Protocol and the public Platform,
   page, route, command, i18n, and existing outlet services.
5. CordisXMono PR: from the then-current `origin/main`, pin only compatible
   merged protocol and host commits while retaining all concurrent pointers.

The Host and plugin retain separate repositories, packages, tests, and release
boundaries.

## Validation boundary

Protocol validation covers strict structured identities, duplicate provider
ids, cross-provider remote-id collisions, provider-aware scope fingerprints,
session list/search pages, cursor/provider mismatch, and rejection of naked
session ids.

Host automated coverage includes:

- provider registration conflict, generation replace/drain, health, timeout,
  cancellation, and cleanup;
- two providers returning the same remote session and model ids without
  collision;
- model list, create, initial-turn partial failure, list, search, read, resume,
  fork, archive/restore/delete, submit, steer, and interrupt routing;
- persistence across adapter restart with provider-specific data roots;
- source identity, provider/session permission scope, last-target audit, deny,
  unsupported capability, and plugin disable/re-enable;
- app-server handshake, request correlation, notifications, malformed frames,
  process exit, and secret-free diagnostics;
- CDP binding payload/concurrency/timeout limits and proof that no raw bridge,
  child handle, credential, or app-server message reaches the renderer;
- CLIProxyAPI model endpoint compatibility with a deterministic mock Responses
  server;
- page provider filter, composite selected-session state, search, model choice,
  creation, detail, error, empty, loading, keyboard, focus, and cleanup states.

Repository gates are focused tests followed by `npm run check`,
`npm audit --audit-level=high`, and `git diff --check` in every owning
repository. Real smoke uses an isolated Codex Desktop renderer, a provider-
specific temporary `CODEX_HOME`, the installed `codex app-server`, and a local
mock CLIProxyAPI Responses endpoint. It must show two providers with colliding
remote ids routed correctly, capture the real provider/session page, and prove
that native Codex session selection was never changed.

## Local conversation runtime support

The [optional conversation settings](https://github.com/cordisx/cordisx-protocol/blob/2fa3f7495a6b4f97d3c66f67b95109b4b9a1bab0/.agents/docs/platform-capabilities/input-receipt-v1.md) require a supporting connection. Direct local Codex discovers the native model catalog, reasoning levels and configured MCP names. A Host review can narrow configured stdio or HTTP servers or exclude named tools. This review never supplies a server endpoint, credentials, executable or a new grant. An idle model switch waits for native readback. Turn acceptance and history attribution are separate states.

A restricted session records intent before creation and binds the resulting native session ID before execution. Reopening reapplies the policy, verifies the configured catalog and requires positive readback of retained tools. Startup, incomplete or empty tool listings cannot confirm individual exclusions. If the process exits before binding and native source metadata disappears, the ambiguous session remains unavailable for execution. The Host can recover a surviving exact native marker on resume. Otherwise users can inspect the history and create a new restricted conversation. These checks cover operations through this Host and adapter. Other native clients and independent installations retain their own authority.

For a direct local Fleet composition, enable the native AGY provider by adding `"platformRuntimes": ["agy"]` to the version-one launcher configuration. The Host starts AGY under the existing native login, discovers the models and reasoning levels of that account, and maintains session records separately for each composition and profile. Old Channel stores retain their normal schema and permissions. Platform AGY effort uses version five of its own store. A Host without this provider leaves that separate store unused. Restoring a supported Host resumes access. Interrupted operations with an uncertain outcome require reconciliation.

AGY can read the selected working directory without an approval request. Interactive permission requests are declined and the Host supplies no MCP servers. A real isolated probe observed approval requests for writes, commands, an outside file and a symlink to that file. Network isolation and protection from all native tool behavior are unverified. Choose a directory suitable for the model to read. Service-owned shared-backend connections expose only the capabilities of their own native bridge. They may omit model switching, MCP review, questions and the optional AGY provider.

## Fast mode in the development version

The Platform service checks the selected model and service before offering Fast. For a native OpenAI subscription, it checks the account type and the provider-specific model catalog. For a configured service, it uses that service's declared tier support. Only the model capability reaches the plugin. New empty sessions can request Fast through creation settings v2. An idle session changes speed through exact-session control and a fresh runtime settings notification. Read the same session again to verify its effective speed. A cold or disconnected session may lack a current tier observation. Preserve the draft and display the setting as unknown until an authorized resume or later observation establishes it.

To verify the native send path locally, capture the request at a synthetic Responses endpoint and compare a Fast turn with an ordinary turn. Record the runtime version and whether the service reported the capability. A loopback capture verifies the outbound tier. Commercial availability, billing and latency require separate service evidence.

## Paired SSH workspaces in the development version

The service profile owner manages paired SSH workspaces with `cordisx ssh-workspace <list|verify|add|remove>` (persisted atomically with `0600` permissions in the profile's Platform runtime state directory as `ssh-workspaces.v1.json`). Each entry names the SSH account, port, pinned Ed25519 host and client public keys, existing remote absolute directory and configured native model provider. Set file ownership to the service account and remove group and other write access. The paired client key must be available through the service's SSH agent. A profile owner can specify a dedicated local socket with the optional `agentSocket` field. Before launching `codex app-server --listen stdio://`, the remote command verifies that the configured POSIX working directory exists and that `codex` is on the noninteractive PATH, classifying unreachable hosts, host-key mismatches, authentication failures, missing remote directories, missing `codex`, and `model_provider` mismatches into explicit diagnostics rather than advertising broken targets. Private keys, model credentials and agent sockets do not travel to the remote runtime.

The Host returns a distinct provider reference per workspace and opens a Codex app-server over SSH. A matching absolute directory and Host-issued session are required for remote writes. The first implementation uses native read-only sandbox settings and declines privilege escalation. The selected cwd does not establish a filesystem confinement boundary. If the pin, account, client key, cwd or model provider changes, the owner must pair the new identity separately. In an isolated plugin browser test, the Host requested one-time permission and the installed Codex app-server ran a tool over loopback OpenSSH. The tool read a synthetic file in the selected remote directory. The browser displayed the matching reply from a synthetic model endpoint. A second model completed its turn without requesting that tool. External servers and production inference still require separate verification.

## Session execution settings in a Platform chat

An authorized Platform task read can include the observed execution scope, approval policy, and reviewer, with missing fields displayed as unknown. Native thread creation, explicit resume, and settings notifications supply this evidence. Reading the session never resumes it. A hosted dialog uses the full provider/session reference and a connection-bound observation ID, drawing its choices from the native permission profile catalog and effective approval requirements for that workspace.

In a standalone local Codex service, use a synthetic idle session to verify a change. Select a read-only profile with a human reviewer in the Host dialog, read back the resulting scope and approval policy, send one ordinary test turn, and reopen the session. Confirm that another renderer cannot replay the offer, and note that a fresh runtime observation may be needed after reconnect. Paired SSH, ACP, and Channel-controlled runtimes retain their own policies. While a custom profile can be identified on readback, the current chooser offers only built-in profiles with known execution semantics. Current tool approval cards, plugin permissions, profile defaults, and other chats have separate owners.

The standalone Host checks that the selected thread is idle immediately before applying a permission change. A new turn from the same owner waits until that check and update finish, then runs its original authorization check before dispatch. A native execution request with an unknown outcome can leave permission editing unavailable on that thread until a new backend connection supplies fresh evidence. Ordinary chat reads and other sessions remain available.

On creation, the standalone Host applies its configured approval default when available. For an existing session, use its observed settings. A change is confirmed for subsequent turns only after the runtime reports the selected scope, approval policy, and reviewer. An uncertain outcome requires a fresh observation before another change can be reviewed. [Protocol contract](https://github.com/cordisx/cordisx-protocol/blob/1237c1bcca69d69196e90e9780c051fc9df2bf2d/.agents/docs/platform-capabilities/execution-policy-v1.md)

## Reviewed Web continuation in the development version

The standalone Host can link an idle local Codex conversation created through the current Web service to a separate Claude Code ACP session. The source and destination retain their own provider and session IDs. The Host verifies the source working directory, default work mode, read-only sandbox without network access, human reviewer, and current execution settings. It uses a destination with built-in tools disabled and only the scoped history tool configured. A Channel-owned thread, a remote workspace, a stale configuration, or an unverified execution policy makes this path unavailable.

A fresh, Web-created local Claude Code session can also link to a new Claude Code session on another configured model service. The Host uses the source worker's observed identity along with its configured service route and credential. The source must be idle, with no unresolved turn, and the worker must still be available in the current service generation. The text projection is limited to 1,024 turns and 1,048,576 UTF-16 code units across user and assistant text. The review discloses that the Platform transcript omits attachments, raw and encrypted reasoning, and other unsupported material. Confirm the new model and service in the review.

The Host places a durable hold on the single source before dispatch. The preceding Host build recognizes the existing `unknown` session state and refuses writes on the affected source. After a restart, the current Host verifies the original journal, exact source identity, and receipt before releasing the hold. A request that never reached target creation can be released when the journal proves that no effect was reserved. If target creation may have started, an absent or uncertain receipt keeps the source fenced. The original history and other sessions remain available.

An isolated Platform Claude worker forwards only Anthropic Messages or token-count requests that name the selected model. The relay caps each JSON body at 16 MiB. A reviewed history recipient also checks the current transfer authority before each request, including requests with cached history. Ordinary Channel sessions follow their existing service policy.

A Host-owned review identifies the requesting plugin, source session, destination runtime, model service and model, requested history categories, and omitted material. Ordinary source-read access lets the plugin request a preview. Transferring history requires the reviewed operation. Every tool read checks the receiver and its current turn, the selected service route, the committed relation, the source version, and the effective permissions for each history link. Changing a relevant policy invalidates the previous approval, even if the policy is restored. Reopening the destination in the same running Host can rebind an otherwise valid review for the same plugin artifact and module generation. After a service restart, the receipt remains available for reconciliation. The source history requires a new valid authority. The initial verified recipient is Claude ACP 0.113.0.

When verifying a new Codex build, first send a normal turn in a dedicated session. If both native creation and the first turn omit the collaboration mode, resume that synthetic session without supplying a mode and inspect the native response. Codex 0.173.0 reports `default` on this readback. The Host may use that verified default only for a fresh thread it created on that exact runtime version. Preview does not resume a thread. Other runtime versions and previously opened threads require independent evidence of the current mode.

To verify this path, configure separate synthetic Responses and Anthropic model endpoints and use a dedicated work directory. Send a distinctive synthetic marker through the source, choose the other runtime and service, submit a new draft, and inspect the exact Host review. Confirm once. Approve only the scoped history tool in the new session and verify that the destination model receives the marker through that tool. Record the native versions, source and destination identities, the number of signed submissions, and whether the full plugin UI was exercised. A timeout or disconnect calls for read-only reconciliation with the original operation ID. Never replay a turn or a continuation automatically.

For a model change within the same runtime and model service, verify the full session reference before and after the change. Send one distinctive marker before switching and another afterward. Check that the new model received both markers, that the working directory remained the same, and that any requested reasoning effort was applied. In isolated adapter tests using synthetic model endpoints, local Codex, DSH, Claude Code, and AGY all retained the same session across the change. Codex and Claude Code also confirmed the requested effort. Configured AGY ACP requires a compatible Google Generative AI service along with an eligible runtime and gateway policy. An AGY service that works only through its CLI is absent from this catalog.

Browser tests ran with real local workers and separate synthetic services. Codex linked to a fresh Claude Code session. In a separate test, Claude Code switched models in place, sent a second turn in the same source session, and then linked to a new Claude Code session on a different service. Both runs required a single Host confirmation. Each destination received source text through the approved history tool on the selected model.

DSH and AGY support same-session model changes on compatible services. For reviewed history transfer, the current Host has neither a verified Web source binding for these runtimes nor a recipient adapter for them that checks the selected model, limits tools to the scoped history reader, and enforces revocation on every outbound request. AGY read a file in an isolated test without issuing a permission request. The Host reports these transfer paths as unavailable. Codex 0.173.0 can fork across model services, but in a native test the receiving service also received source content under the previous model name. Because the fork API cannot select history categories, the Web Host does not expose it under the reviewed transfer contract.

To verify historical navigation, open both dedicated sessions after a reload and check the optional `continuationEvents` on each authorized read. The same operation and commit time appear as outgoing at the source and incoming at the destination, even when a conversation has only one business turn. Follow a visible peer through normal Host navigation. The Host omits peer identities outside the plugin’s current visibility. A different application source or profile sees no such record. These reads never send a turn or repeat a transfer.

Count signed confirmations, business turns, and model HTTP requests separately. A worker may send auxiliary requests. Verify the models at both endpoints using only the model names and presence of a synthetic marker. If reconciliation cannot find a receipt for the original operation, keep the draft and report the outcome as unknown. The start may still be waiting to reserve its operation ID.

After a backend restart, a dormant session may retain its history without a current execution or Fast observation. When the exact task advertises recovery, open its permission menu and select **Resume session and read settings**, then verify the restored session reference and native settings. This action does not send a message. Older catalogs require a positive exact match in the bounded list of active native sessions before offering this action.

### File turns and observed history

The optional file submit method uses the existing exact session grant. Check the current model descriptor, validate the entire selection, and retain the draft if any file cannot be sent. A Codex text file becomes a named UTF-8 input segment. Images use native image input on models with a verified image modality. Verify text at a synthetic receiver and compare decoded image dimensions and pixels because the runtime may re-encode images. Test a model change between selection and submission and check that the receiver got no partial turn. See the [public envelope and history contract](https://github.com/cordisx/cordisx-protocol/blob/1237c1bcca69d69196e90e9780c051fc9df2bf2d/.agents/docs/platform-capabilities/turn-files-and-history-v1.md).

The service-owned Platform and the Desktop intermediary have separate session and permission owners. A plugin uses `ctx.platform.turns.submitWithFiles` and `ctx.platform.tasks.read` with the exact provider and session. A launch-scoped agent uses the published `session_read`, `session_watch` and `session_send` tools on its own attached Desktop. The Host binds its native request transport while starting the intermediary, independently of the UI resource transforms. A missing transform can disable the Desktop picker or submission control while native reads and separately authorized sends remain available.

For a delegated image turn, use `session_send` in start mode with the chosen model in `params.model`. Supply inline PNG or JPEG bytes as canonical base64 data URLs. The Host decodes the bytes before dispatch so that malformed images cannot be silently converted into text by the runtime. The remote service must declare image support for this model and the live Codex model catalog must confirm it. The launch checks the exact native approval, target, source, operation, model and complete approved input before borrowing the current provider credential. A declaration or a route discovery result grants no permission. A changed service binding rejects the operation. File paths, external URLs, steering images and image input on an unpinned new session cannot use this admission. Reconcile an uncertain outcome with the original operation ID.

To verify shared-server behavior, attach two clients to a private Unix socket created by the test owner. Use the WebSocket handshake for either a direct Unix connection or the public byte-stream proxy. Resume the exact thread on the second connection, read matching completion events on both and compare input bytes at an isolated Responses receiver. Starting another daemon creates a separate server identity. A history read proves the stored result; verifying a visible Desktop conversation also requires observing that window's subscription. See the [Codex App Server guide](https://developers.openai.com/codex/app-server/).

For file delivery, test the Web and desktop transports using two synthetic UTF-8 inputs at the published per-file and combined byte limits. Compare the received byte count and SHA-256 hash for each input, along with the native turn count and the receiver's request count. Encoded data and surrounding request headers also count toward transport budgets. If a renderer request is aborted, delivery remains uncertain until the operation receipt or native history confirms the outcome. Keep the selection and reconcile it before offering another submission.

Some native versions omit executed commands from a subsequent thread read. The local adapter supplements the native history with observed start and completion events. Its private, provider-scoped ledger stores item identifiers, order, tool names, states and exit codes for sessions the adapter has opened or read. It retains up to 8,192 entries per provider. Arguments, output and file bytes stay out of this ledger. Missing runtime observations remain unavailable. To reproduce, run a harmless failing command in an isolated thread, compare the native notifications with the later thread read, then reopen the provider and verify the same exit code. Removal through the adapter clears the session's observations. Native history replay can assign a different identifier to a compaction. When that identifier differs from the live notification’s, the adapter retains the native marker with an unknown status and displays it once.
