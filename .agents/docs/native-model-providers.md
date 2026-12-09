# Native Model Providers

Experimental Host implementation. This is distinct from Provider Fleet's
separate conversation surface. The public renderer contract is
[Model Providers V1](https://github.com/cordisx/cordisx-protocol/blob/main/.agents/docs/model-providers-v1.md).

Composer provider/model menus are selection surfaces. Readiness and operation
feedback must not be inserted as message rows; use the
[common notification boundary](notifications.md#composer-model-menus).

## Side conversations

The native composer selector also operates in side conversations. Each visible
composer owns its provider/model selection, reasoning effort, Fast setting and
Send scope independently. Switching a side conversation does not change its
parent conversation's selection.

On Desktop versions that support attached side chats and paginated parent
history, CordisX uses the native attached conversation path. These side chats
retain their history; they are not ephemeral. A persisted history does not by
itself establish cross-provider resume support: native versions can reject a
provider change for either a main or attached conversation. Older temporary
side chats cannot resume a different provider. CordisX refuses the destructive
unsubscribe step for an ephemeral thread.

Selectable providers come from the profile's actual configured and managed
catalogs. Side chats use the same service health, permission and Responses
compatibility checks as the main composer. A visible provider is not evidence
that inference succeeded.

## Ownership

Managed Node plugins register their own service and publish an accepted native
provider catalog. Providers already configured in the effective Codex
`config.toml` are projected beside them from `model_providers`,
`model_catalog_json`, `model_provider`, and `model`. Relative catalog paths are
resolved from `CODEX_HOME`. The global catalog describes model capabilities, not
provider membership. Without an explicit Host mapping, only a top-level explicit
`model_provider` plus `model` pair establishes membership; the global catalog
supplies display metadata for that exact ID. An omitted `model_provider` means
the native default, not the sole custom provider. Managed providers take precedence
when an ID is present in both sources. No particular gateway plugin is required.
The launcher writes each ready managed provider's endpoint and authentication
into the private managed configuration, then exposes only provider titles,
model IDs, aliases and ownership to the renderer. Config provider bodies and all
credentials stay outside renderer descriptors. Unauthenticated managed endpoints
are restricted to loopback.

### Explicit Config Provider Catalogs

Set `apps.codex.profiles.<profile>.configModelCatalogs` in the existing CordisX
home configuration to map each configured provider ID to a local JSON catalog.
For example, the profile body may contain:

```json
{
  "displayName": "Default",
  "dataMode": "shared",
  "configModelCatalogs": {
    "deepseek": "catalogs/deepseek.json",
    "modelhub": "catalogs/modelhub.json"
  }
}
```

Each file uses the existing catalog shape:

```json
{
  "models": [
    {
      "slug": "MODEL_ID_CONFIRMED_FOR_THIS_PROVIDER",
      "display_name": "Model",
      "aliases": []
    }
  ]
}
```

Replace the placeholder only with IDs explicitly confirmed for that endpoint.
The example is not a supported-model list for either service. A gateway can
serve multiple vendors, and different providers can share a model ID. Neither
model prefixes nor display names establish ownership. A single provider's
explicit file is authoritative; the global catalog and active model cannot add
missing IDs. Duplicate IDs keep the first entry within that file. There is no
implicit merge across profiles or discovery of native `*.config.toml` files.

Paths are relative to the effective `CODEX_HOME` (or absolute local paths), not
the CordisX config directory. URLs are rejected. Files are bounded to 32 MiB;
the config is bounded to 4 MiB, and at most 128 mappings are accepted. The
selector projection includes model IDs, labels, aliases, and validated
reasoning metadata from `supported_reasoning_levels` and
`default_reasoning_level` when available. Empty, missing, malformed catalogs or
removed providers produce sanitized `configModelCatalogs` launcher diagnostics
(`catalog-empty`, `catalog-unavailable`, `provider-missing`), with no file paths
or configuration bodies. Check `cordisx logs codex <profile>` for these codes.

Mapping edits use the normal home configuration and take effect on the next
launch of that CordisX profile. Catalog contents are reread on menu refresh and
submission validation. Vite's unnamed `development` profile does not inherit a
named profile's mappings. No mapping activates a native Codex profile, changes
endpoint/authentication, or grants permissions. Codex still owns request routing.

Existing union catalogs need explicit per-provider membership before all custom
choices can be restored. Keep the global catalog intact for Codex capability
metadata; create the separate files and mappings from known endpoint support.
Without ownership information, an empty custom-provider menu is intentional and
is not evidence that migration or desktop acceptance has completed.

The Host owns the Model services settings destination, provider rows, grouped
model menu, and native selection adapter. Plugins decorate their own published
IDs and can insert supplemental action rows through `ctx.modelProviders`.
An action may open authentication, API-key setup or plugin settings; the Host
does not prescribe a login flow. Plugins remove the supplemental row when it is
no longer needed. Branding does not register an endpoint or establish readiness.

### Native connection identity

Desktop builds that validate the process-level provider need more than a
per-thread configuration override. After the Host admits a configured or
managed Responses provider, its intermediary opens a native app-server
connection with that provider identity. The connection uses an inert loopback
default; the admitted thread request supplies the actual endpoint and
authentication in memory. Credentials are not put in process arguments or
persisted by this transport.

Thread IDs and native history stay unchanged. Subsequent turns, interrupts and
approval replies follow the thread's connection, while global account and
configuration requests stay on the original connection. A failed connection
does not select another provider or replay an uncertain turn. The intermediary
owns these processes and terminates them on disposal. Native permission and
Send authorization checks remain in force. Model data frames have no fixed
CordisX byte cap and are accumulated as fragments until their frame boundary;
a large valid history reply does not terminate the provider connection. Worker
exits and input errors record safe lifecycle metadata including the provider,
exit code or signal, without recording request content or credentials.

### Native resource compatibility

Resource discovery follows static imports, literal dynamic imports and finite
Rspack async filename tables within the installed application archive. It does
not execute application code or modify the signed App. Repeated copies of one
exported module factory can be adapted together; competing capability owners
and changed resource bytes still reject adaptation. Lazy resources are fenced
and acknowledged when they load. Each composer uses the runtime's existing
model registry, including plugin-owned titles, icons and startup state.

Builds that report a confirmed incompatibility at launch show a notice in the
primary Desktop window (`app://-/index.html`). The notice identifies the
affected feature, model provider switching, and directs the user to Model
Services in the CordisX Manager to view their configured providers. Pending
checks, disabled routing and transient discovery failures leave this notice
silent. When the selector is missing, check the launch diagnostics described in
the [native debugging runbook](native-debugging-runbook.md).

### Selector icons

The Host may infer a provider brand from its structured endpoint and then a
bounded exact provider-name alias. Model icons are resolved separately from an
exact or namespaced model ID and then a display name; they never inherit the
provider icon. Unknown, deployment-style, and ambiguous IDs retain the generic
model icon. Branding is presentation only and does not change catalog
membership, defaults, routing, authentication, or grants.

`apps.codex.profiles.<profile>.selectorIcons` can override those decisions for
non-native providers. `providers` maps a provider ID to a built-in provider
brand key or `generic`. `models` maps a provider ID and exact model ID to a
built-in model brand key or `generic`. An explicit `generic` disables inference.
Provider and model keys are separate, so a Moonshot provider can show a Kimi
model and an OpenRouter provider can show OpenAI, Claude, or Gemini models.

```json
{
  "selectorIcons": {
    "providers": { "gateway": "openrouter" },
    "models": {
      "gateway": {
        "openai/gpt-5.6": "openai",
        "private-deployment": "generic"
      }
    }
  }
}
```

The maps accept at most 128 providers and 512 exact model IDs per provider.
Unknown keys and malformed IDs reject the profile without echoing their values.
The native `openai` provider ID is reserved and cannot be overridden; its Codex
provider mark and native model catalog behavior remain unchanged. Plugin
provider presentation wins over automatic provider inference when no user
override is present. No URL, external image, SVG source, credential, or
connection field is accepted by this setting.

## Selection

### Experimental Dynamic Catalogs

The opt-in profile field `dynamicModelCatalog: true` watches the configured
local catalog files and base Codex configuration asynchronously. Selection and
submission consume an atomic in-memory projection instead of rereading those
files. Parent-directory watching handles atomic editor saves; bounded periodic
reconciliation repairs missed file events. Renderer invalidations are scoped
to the admitted document generation and reload a complete safe snapshot.
The default remains the existing pull/read-on-validation behavior.

An invalid model catalog retains the prior list only while its base configuration
source identity is unchanged. A valid empty catalog clears membership; removing
a configured provider removes it. A broken or changed connection configuration
cannot attest account/endpoint continuity and does not reuse the old list.
This base-file identity is not an effective layered native connection resolver.
The option preserves branding and never changes native endpoints, credentials,
defaults, or an active request. Live updates do not apply draft model fallbacks.
Full model-source management and script execution are not provided by this flag.

Host-private discovery provides an explicit owner-binding capability and an
adapter registry. The built-in registry has separate strict adapters for
DeepSeek, OpenCode Go and OpenRouter. For those exact official endpoints, the
selected profile may use its effective `env_key` or inline private bearer token
for one bounded `GET /models`. Selection receives only safe model metadata; the
credential and endpoint remain in launcher Node. A title alone never redirects a
credential to a different endpoint. Unsupported endpoints, unauthenticated
providers and unknown or layered credential shapes remain static/manual.

Remote discovery is enabled by default for supported native config providers.
Set `nativeModelDiscovery: false` on the selected CordisX profile to keep only
its native active-model and `configModelCatalogs` membership:

```json
{
  "displayName": "Default",
  "dataMode": "shared",
  "nativeModelDiscovery": false,
  "configModelCatalogs": {
    "deepseek": "catalogs/deepseek.json"
  }
}
```

This profile-wide setting takes effect on the next launch. It is independent of
`dynamicModelCatalog`, which only watches local files. When disabled, startup,
timers and Manager refresh make no remote model-list request. This stage does
not provide per-Provider source strategy editing or a native-config script source;
those require a separate configuration and management contract.

Automatic native-config results and their last-known-good copy are session-only
Host memory. `native-catalog-management.json` stores display overlays, not the
remote model list, endpoint or credential. A restart reacquires the list in the
background; failed same-scope refreshes retain only the current session's LKG.

### CordisX-Owned And Native-Only Connections

CordisX-owned Provider discovery and native-only credential reuse are different
paths. The Host-private `ManagedProviderOwner` owns explicitly provisioned
endpoint, protocol, discovery consent, strategy and supplement settings. It
stores complete connection records, including API keys, in the selected
`apps.<app>.profiles.<profile>.managedProviders` section of the owner-only
CordisX `config.json`. This path does not use Keychain or another password store,
and it does not automatically import Codex configuration, environment or
secrets. Legacy `cordisx/host-provider/v1` Keychain records are left untouched.
Plugin service configuration is deliberately not used: no plugin receives this
key, a resolver, or a request capability. These APIs are not plugin extension
contracts.

### Explicit target-profile synchronization

An optional `apps.codex.profiles.<profile>.providerBindings` list binds an
existing CordisX-managed connection to one stable provider ID in that selected
Codex profile. Each entry contains only a stable binding ID, stable connection
ID, target-local provider ID, enablement, `process-env` credential delivery, and
optional display overlay. Endpoints and credentials remain in the managed owner;
the native target receives an environment-variable name, while the corresponding
secret is read from the CordisX profile configuration and added only to the
launched process environment after the target write is committed and read back.

Native `model_providers` remain authoritative and are discoverable without any
write, import, adoption, or ledger creation. Import and adoption are separate
explicit lifecycle operations. Stable connection and binding identities, rather
than names, endpoints, credentials, or model IDs, distinguish connections and
make repeated startup idempotent. Disable, detach, and tombstone stop management
without deleting the target table automatically.

Managed updates compare the last-applied, desired, and actual target values in
coherent `display` and `routing` groups. A user edit that conflicts with one
group is preserved and reported as a non-modal warning; independent groups and
other connections continue. Unknown fields, comments, unrelated tables, native
providers, and catalog paths are preserved. CordisX never silently reverse-
imports a target edit.

The Codex adapter validates TOML before a compare-and-swap commit, journals the
target and private non-secret binding ledger for recovery, and reads the actual
target again for projection. The read model separates persisted, resolved,
runtime, and synchronization state. A persisted route is not presented as
runtime-active; layered resolution is unsupported and runtime activation remains
unverified. Codex direct-profile discovery, synchronization, import, adoption,
and detach are implemented. Claude Code, Gemini CLI, and OpenCode target adapters
remain unsupported and are reported as such rather than inferred from similar
configuration concepts.

The owner issues random connection, scope and credential revisions, never a hash
of a key or a reference name presented as an upstream account identity. Replacing
a key, endpoint or protocol rotates the credential-binding scope. Supplement
migration across that boundary requires a separate explicit action; an update
with old nonempty supplements is rejected. Other setting changes preserve scope
but retire old request leases. Removing a connection atomically removes its
record and secret from the selected profile configuration.

One owner holds a private, profile-scoped directory lock. It never steals a
possibly live lock; abnormal termination requires explicit stale-lock recovery.
Managed-record changes or lock loss retire the owner. Writes use the shared
validated home-config lock and atomic replacement, preserving unrelated
concurrent edits; invalid existing content is never overwritten. The file and
owner directories remain `0600` and `0700` respectively. A 60-second
Host-private capture callback is the only secret input to the internal management
API; read/save results, CLI config output, logs and feedback contain safe metadata
and status, not keys or credential references. No shared renderer secret field
is provided.

Built-in adapters receive only a fixed request capability. It admits exactly the
saved official API base plus `/models`, with no caller headers, body or redirects:
`https://api.deepseek.com/models`, `https://opencode.ai/zen/go/v1/models`, or
`https://openrouter.ai/api/v1/models`. The Host resolves that connection's own
credential for a short operation, bounds the body to 8 MiB and cancels old
operations on update, deletion or disposal. Its production registry contains
only built-in Host adapters and accepts no plugin registration.
Errors from configuration persistence and transport are value-free. The existing trusted-code
model still applies: this is capability isolation, not a sandbox against arbitrary
code running with the user's OS identity.

The production profile launcher now composes this owner with model discovery,
the management channel, scoped overlays, manual supplements and developer scripts.
An OS-native secure text prompt captures provider keys; the management channel
only carries replacement intent. Script configuration is write-only and trusted
when explicitly saved; see [developer script sources](script-model-source.md).
Restoring settings never executes a script, and generic refresh never runs one.

Profile catalog state contains source LKG, overlay preferences and script
configuration as validated plaintext JSON in the owner-only versioned profile
state file, `<profile>.lock.state.v2.json`. The former unversioned encrypted
state file is not read, overwritten, deleted, or treated as a successful
migration; a missing v2 file starts with empty transient catalog state while
managed Provider records continue to load from `config.json`.
The owning profile lock serializes atomic writes, rejects observed external
replacement, and fences state to its profile namespace without a Keychain-held
encryption key. Complete empty replaces the
source cache. Scope/strategy changes do not reuse an unrelated cache. Script
results remain session-only. Pausing discovery cancels acquisition without
deleting source members. Explicit authentication/account denials prevent new
submissions even when retained rows remain visible.

Responses connections use the existing Host-private native credential broker.
For native configuration catalogs, the Desktop selector and Platform runtime
targets share their eligible model list. Explicit pins appear first in their
saved order. Other configured models follow the source catalog order, followed
by any additional eligible discovery rows. A blocked model or a denied route is
excluded. The default model is reported separately when eligible and keeps its
place in the list. The management table retains its own deterministic row order
for editing preferences.

Management snapshots never include its secret, command or lease. Overlay blocks
are enforced at submission admission; pinning changes only ordering. A listed
model is not proof of protocol support. Compatibility, route availability and
the user's blocked preference are independent. The Host keeps the configured
provider's `wire_api` in launcher-private state: `responses` is required for the
current native submission path, `chat-completions` is explicitly unsupported,
and omission uses Codex's current `responses` default. An explicit unrecognized
protocol remains unknown in the bounded Host projection and receives no
eligibility; current Codex rejects such a value when it loads configuration. On
a Responses connection, exact native catalog or manual membership is an explicit
usable declaration. Automatic membership still requires per-model
`protocolCapabilities.responses: true`; `false` is explicitly unsupported and a
missing capability remains unknown. Management rows retain this tri-state
compatibility separately from `selectable`, route availability and the user's
blocked preference. Unknown and explicitly unsupported automatic members remain
visible for management but are not ordinary selector choices. A compatible
blocked row remains visible in blocked management and can be restored.

OpenCode Go accepts the bounded OpenAI-compatible list returned by its dedicated
Go endpoint without treating one observed model count as a limit. OpenRouter
retains every structurally valid namespaced catalog row for management. It marks
only bounded interactive rows with text input, text output, `tools` and
`tool_choice` metadata as Responses candidates; dynamic `~` aliases, batch
routes and rows missing any required metadata remain visible with an explicit
unsupported capability for this synchronous native-selector path. OpenRouter
documents `~` names as moving latest-version aliases and `:batch` models as
asynchronous batch routes; excluding them is a CordisX reproducibility and
interaction policy, not an upstream statement that they lack Responses support.
The candidate rule is service-contract evidence, not an individual runtime test
or a GPT-family allowlist. Fixture coverage, including previously observed IDs,
is not a permanent allowlist or a live upstream acceptance claim.

The [official DeepSeek Responses guide](https://api-docs.deepseek.com/guides/responses_api)
and [Codex integration](https://api-docs.deepseek.com/quick_start/agent_integrations/codex)
confirm native Responses support. The built-in adapter confirms the exact
`deepseek-flash`, `deepseek-v4-pro`, `deepseek-v4-flash` and
`deepseek-v4-flash-vision-exp` identifiers on the official endpoint. The latter
two are retained only as accepted legacy identifiers routed by DeepSeek to the
current service; CordisX preserves the submitted ID and does not create an
execution alias or claim a separate current vision model. Other IDs remain
unknown. The base URL stays
`https://api.deepseek.com/`, not `/responses`: upstream Codex appends the operation
path. No Responses/Chat conversion layer is required or implemented.
Upstream Codex owns HTTP, semantic SSE events and full stateless conversation
history, including paired function/custom-tool results. Offline protocol fixtures
and intermediary pass-through checks are not real App or upstream HTTP acceptance.

The admitted native document channel exposes read, cursor subscription and
CAS commands, with full snapshot resynchronization. No plugin API is registered.
As elsewhere in the trusted renderer architecture, this is not an OS or arbitrary
same-document-code sandbox. Tests use fixture configuration/transport and fixture
App resources; no real App or live provider usability is established by those tests.
Native-only connections continue to use native/manual catalogs until
their actual native owner can provide an audited discovery capability. That
optional compatibility dependency does not block CordisX-owned credentials.

The internal catalog contract separates a base strategy from optional same-scope
manual supplements: auto/native `only` uses the base list, `augment` also includes
explicit exact IDs, and manual replacement bypasses discovery. Supplement-only
entries are user-declared, not server-verified. Complete empty replaces only the
base list; deleting a supplement does not remove an ID still listed by the base.
Scope changes isolate both layers. A supplement may also declare
`protocolCapabilities.responses: true` or `false` for one exact model ID in that
connection scope. This is a user compatibility declaration, not adapter evidence.
It overrides the automatic value across refreshes; omitting the field in a full
supplement replacement deletes the declaration and restores automatic or unknown
state. Changing only a label preserves the existing declaration through the
Manager editor. An unlisted manual supplement on a Responses connection remains
an explicit usable membership declaration, while a label-only supplement for an
automatically listed unknown model does not elevate it. The Manager ships manual
and supplement editors plus the separately trusted developer script controls.

The plaintext state file is a single-owner store, not a cross-process transaction
service or an upstream account-attested cache. Real native
flow verification and user acceptance remain separate
delivery gates. No provider API request is made by enabling the local-file flag.

Provider changes prefer an exact model ID, then a unique explicit alias. An
ambiguous or absent match opens the provider's model submenu; labels are never
used to guess equivalence. Existing-thread provider choices are staged for the next ordinary Send.
During an active turn, provider, model, and reasoning choices are retained as a
renderer-only next-Send draft. The current native selection and response remain
unchanged, and completion or cancellation of the response does not apply the draft.
The selector labels the next-Send choice separately from the current selection.
Only a subsequent ordinary Send consumes the draft after scope, catalog, effort,
and authoritative idle checks. Without experimental logical continuation, an explicit selector choice followed by
ordinary idle Send directly applies a cross-provider draft without an additional model confirmation. The experimental
logical continuation path asks for its mode and history authorization first. Native permissions
and approvals remain unchanged. Busy Send uses the native default queue/steer
action without consuming the draft. Same-provider model/effort Send uses the existing
marked-request authorization without resuming the thread. Edit/retry, steer, queue,
and previously queued messages do not consume the draft. Navigation, reload, and
renderer disposal clear it; it is never transferred to another thread.
An active turn is not interrupted automatically. A cross-provider ordinary Send
uses the persistent continuation described below; it does not automatically
compact history.

The capability-checked Codex adapter synchronizes the native composer selection.
Same-provider changes retain the thread; cross-provider continuation uses a new
native thread with the selected provider. The accepted native operation and its
destination selection establish the effective provider. New drafts use the
private configuration defaults.
Within one App/profile launch, the last explicit Provider and model selection
in a new draft or existing conversation becomes the preference for later new
drafts. A new draft applies that exact pair only when its provider catalog (or
the native OpenAI catalog) still offers the model. If a remembered model is no
longer available, the draft waits for an explicit model choice instead of
silently choosing another model. A newer explicit choice always wins over a
pending automatic preference; ordinary Send is fenced until a displayed exact
preference is applied.

Before the first explicit selection, `apps.<app>.profiles.<profile>.defaultModelProvider`
is used when it resolves to `openai`, a ready managed Provider, or an available
config-backed Provider. If the remembered Provider disappears, the configured
profile default or the native Codex default remains the fallback. Restoration,
catalog projection, automatic initialization, and internal staged Send do not
update the preference. The launch-scoped memory contains no credentials and is
cleared when the App restarts.
Config-backed providers pass only the selected `model_provider` and `model` to
Codex, which continues to own their configured endpoint and authentication.
Custom choices are checked against their provider's catalog, including changes
within the same provider. A stale native global entry cannot bypass membership.
Pending config selections are revalidated at preparation and marked-request
authorization; a stale effective config model is rejected before pass-through.
Canceling a pending switch can still restore the exact prior pair. The built-in
`openai` path retains native model selection and is not configurable by this map.
Managed providers continue to use launch-scoped credential leases and provider
tables.
The selector distinguishes the user's chosen Provider from the native session's
effective Provider. An accepted native operation updates the effective Provider.
If an idle existing-thread transition fails after a valid explicit selection,
the selector retains that choice as a next-Send target and remains operable.
Ordinary Send retries the native transition without another model confirmation;
a failed retry retains the target and reports an unexecuted Send. Catalog, owner,
navigation, revision and thread-idleness checks still apply. An invalid or stale
choice is not acknowledged as successful. The Host does not send an ordinary
message through the prior Provider as a fallback.
When the Host acknowledges a selection but the native Composer model callback
fails, the selector accepts and retains that authoritative selection and allows
another explicit provider choice after the operation finishes. The next ordinary
Send retries Composer synchronization before preparing the request. If that retry
fails, Send is rejected while the choice remains available; if it succeeds, the
same Send continues through normal authorization. Unsupported submission actions
do not retry synchronization.
An in-flight selection or synchronization still locks conflicting selector
actions; a completed synchronization failure does not keep that action lock.

Native controls remain available when the adapter is unsupported, its audited
composer seat cannot be found, or the replacement cannot represent the current
selection. Disposal restores native visibility and removes owned React roots,
portals, subscriptions, timers and action signals. Reasoning controls remain
reachable alongside model selection. Managed publications retain optional exact
route reasoning capabilities through the catalog and expose them to the safe
model-list tool. Missing discovery metadata remains unknown; the Host does not
infer new choices from model names or reasoning output. Capability metadata is
validated and covered by the publication catalog digest. See the
[managed-service contract](https://github.com/cordisx/cordisx-protocol/blob/main/.agents/docs/managed-service/README.md#managed-native-provider-reasoning-capabilities).

Modal background isolation (`inert`, `aria-hidden`, or a visible modal dialog)
does not retire an otherwise valid Composer seat. The replacement remains
visible in its existing position with its confirmed selection, but closes its
menu and blocks pointer, keyboard, and selection actions. Modal closure restores
interaction through DOM observation without waiting for catalog polling. Focus
stays with the modal; queued menu focus restoration also checks current isolation.
An actually removed or ambiguous Composer still retires the seat normally.

## Agent access to configured providers

Starting with 0.1.0-beta.31, the native submission composition adds a launch-scoped stdio MCP
server named `cordisx_models`. `list_model_providers` projects the same admitted
configured/plugin/managed provider catalog as the UI, with exact provider/model
IDs and labels. It does not return endpoints, credentials or private binding
tokens. Native OpenAI choices remain in the native model controls.

`select_thread_model_provider` changes an existing conversation's provider and
model only after an explicit user request. It validates the pair against the
current catalog, retains the existing credential broker and requires an idle
conversation already loaded in that app-server. The intermediary fences native
mutations while checking that state and performing unsubscribe/resume. Busy,
unloaded, unknown or concurrently selected conversations are rejected; the tool
does not interrupt a turn or submit a message. A successful native acknowledgement
commits the credential lease and updates the Host selection projection. An
uncertain acknowledgement returns `reconciliation-required`, never an automatic
retry or a claim that nothing changed.

The MCP configuration applies to the launched app-server only; it does not edit
user configuration or change global defaults. Its authenticated binding and
socket are owner-only temporary resources removed on launcher disposal. The
native `create_thread` and `send_message_to_thread` schemas are unchanged: they
do not gain a provider parameter, and this tool does not choose a new task's
provider before its first turn. The separate experimental
[`create_thread_with_provider` tool](native-agent-task-creation.md) reuses native
creation with an exact-source-checked task adapter. The catalog reports
`threadCreation.status=available` only when that adapter is present; otherwise
it reports `native-task-provider-creation-unavailable`. Agents must not substitute
a bootstrap message or an unregistered backend thread. The
[2026-10-28 assessment](history/agent-provider-task-creation-2026-10-28.md) retains
the source investigation and adapter boundary.
This initial path supports switching to a catalogued CordisX provider; selecting
native OpenAI remains a UI operation.

## Desktop Compatibility

### Bidirectional provider continuation

This section describes the predecessor behavior when
`CORDISX_EXPERIMENTAL_LOGICAL_CONTINUATION` is not enabled. The experimental path
uses the [logical continuation modes and authorization](channel-cli.md#model-service-continuation-experimental);
its currently verified fork scope is narrower than the predecessor's native
cross-provider fork and it does not silently fall back after an uncertain effect.

On native builds whose complete local Composer submission and navigation paths
are supported, selecting another provider stages a choice without changing the
source conversation. The next ordinary idle Send creates a normal persistent
`thread/fork` from the currently displayed conversation, with the target provider
and model, and sends the captured input through the original native Composer
operation to that branch. The Host navigates to the destination only after native
acceptance and Composer cleanup. Selecting the original provider before Send
clears the pending change and preserves the draft.

Every subsequent switch forks the current branch. For example, official → A →
official → B carries the turns added in A and in the second official branch; it
does not reopen an older official ancestor. Original histories retain their IDs
and providers, and each accepted destination has a new native chat ID. This
supports continued conversation across providers without claiming that native
same-ID cross-provider resume is available.

The native operation retains the draft input, attachments, work directory,
explicit permission selection, model and reasoning choice. Native Stop interrupts
the destination turn normally. A definite preparation failure preserves the
source and draft; an acknowledged fork that never dispatches can be archived by
its exact owning operation. A dispatched or uncertain request is retained and is
never automatically replayed, archived, or sent through another provider. A
navigation failure reports the failed navigation without sending again.

Continuation uses the existing admitted Responses catalog and credential
lifecycle for configured, managed, and explicitly shared remote providers. A
remote provider's catalog retains its remote Host's management ownership; local
views do not replace that catalog or its service preparation. Unsupported or
ephemeral source conversations, missing native capabilities, unavailable
providers, and incompatible models remain unavailable. Agent provider-selection
tools retain their existing same-thread semantics; they do not acquire Composer
continuation behavior.

Independent native Composer verification on Desktop build 24614 with native
`0.166.0-alpha.6` covered all six directions between official, Aiden and TraeX,
using their catalogued GPT-6.1-Sol models. It included latest-history inheritance,
an image attachment, an explicit request-approval selection, cancellation and
Stop. Native persistence after restart was verified separately. These results
do not establish inference acceptance for every provider/model or side-chat
layout, and do not establish publication, installation or user acceptance.

### Rejected provider changes

Native app-server versions may bind a saved conversation to its original
provider and reject `thread/resume` with `modelProviderMismatch` or
`modelProviderNotConfigured` before applying a requested provider override.
The installed `0.166.0-alpha.6` app-server was observed to reject an existing
managed-provider conversation resuming under built-in OpenAI. Persistent
Composer continuation above avoids that same-ID operation; the rejection
handling below still applies to direct native changes and the agent selection
tool. This is distinct from selecting a model in the current provider or choosing
a provider for a new conversation.

After a definite native switch rejection, CordisX checks that the same saved
conversation still has its prior provider and model and is unloaded. It then
restores that exact session through fresh Host provider preparation. Restoration
commits a candidate credential lease only after the native process acknowledges
the same idle conversation, provider and model, and the initiating document and
selection remain current. It never submits a message or applies the rejected
target. An unsupported change stays visibly rejected; the original effective
provider and the user's pending choice and draft remain available. Ordinary
Send does not repeatedly attempt a change already rejected by this runtime.
The user can cancel the choice or select the current provider to continue.

A timeout, cancelled selection, changed native identity or failed restoration
reports that the connection needs reconciliation. CordisX does not claim the
old session was restored, automatically replay the switch, create a replacement
conversation, or rewrite saved history. A new conversation can independently
select the target provider. Process fixtures prove rejection handling and lease
cleanup; they do not establish same-conversation cross-provider support or real
Desktop acceptance of a new candidate.

The app-server intermediary uses the selected Desktop app's bundled Node runtime,
so the native app-tool peer identity checks retain the app's signed process chain.
The launch shim replaces itself with that runtime and never changes the Host's
Node or global `PATH`. A missing bundled runtime makes this composition unavailable;
it does not fall back to a system Node or disable native peer authorization.

Desktop's native Computer Use registration can persist the App Server launch
path in the default `mcp_servers.node_repl` definition. When the generated
replacement points to this launch's temporary CordisX entry, the authenticated
intermediary substitutes the selected Desktop bundle's own CLI before forwarding
the SDK request. The native SDK still applies the request and returns its
response. Other edits, explicit config files and revisions, and other CLI
paths pass through unchanged. The temporary entry remains private to the
running App Server.

Native submission admission reads the installed App's initial and primary
JavaScript resources plus an optional shared resource without modifying or
launching it. Desktop version/build
strings are diagnostics, not an allowlist. The Host parses submission, model
completion, draft/first-turn context, request normalization and final dispatch
structures. Missing or ambiguous structures report the specific capability.
Local minified identifiers and asset hashes are discovered from the resource.
The older two-stage resource layout retains an exact-content adapter; it is
selected only when both complete resource digests match, regardless of version.
New resource layouts use structural discovery, not additional build entries.
The selector consumes the launcher's verified capability and does not maintain
a second Desktop version allowlist. Admission runs after submission options are
bound, before subsequent native guards and effects; those guards remain intact.
Desktop layouts may move normalization and final dispatch into the shared module
and unify model/effort menu selection. Both menu contracts retain awaited native
update completion; an incomplete or ambiguous owner still fails closed.
Model-update callbacks are resolved within their owning function, so unrelated
minified bindings with the same spelling do not reject a compatible resource.
Final dispatch also supports locally bound synchronous request factories. Native
workspace checks and request construction remain lazy, execute once per call,
and retain both ordinary and extension dispatch paths. The adapter recognizes
these structures rather than pinning support to a Desktop build number.
Desktop may create a thread and reconstruct its first turn in the main process
rather than the intercepted renderer. The draft carries its admitted Send token
in native client metadata as well as config. The intermediary validates that
carrier through the same consume/authorize path and removes it before the native
write. Conflicting or invalid carriers are rejected; a thread ID alone never
supplies authorization. Unmarked first turns retain their existing safety fence.

The launcher admits a new renderer only while its title or URL still identifies
Codex/ChatGPT. After that strict admission, the Desktop may retitle the document
for the open thread; the launcher retains the installed native renderer only
while its target id, debugger endpoint, live session, and `app://-/` origin
remain stable. Evicting an installed renderer on a cosmetic retitle disposes
the submission channel, rejects an in-flight first turn, and reloads the page.

Managed provider tables are launch-scoped request overrides, not persisted Codex
configuration. A restarted app-server can therefore reject `thread/resume` for a
thread that still names a managed provider, which also leaves the native model
control, and with it the Host selector seat, unrendered. Reactive resume recovery
handles only the explicit missing-provider configuration error. The intermediary
verifies that provider against the persisted thread and retries once with a
candidate provider table. The candidate lease replaces the thread binding only
after native resume succeeds; other native errors and failed retries leave the
existing binding unchanged. When the Host cannot vouch for the provider, the
native failure stands.

The Desktop may also request `model/list` for a thread's saved provider, while
managed providers are attached to threads rather than registered in the native
server's startup configuration. For the exact structured
`modelProviderNotConfigured` error matching that request, the intermediary may
return the current, locally owned Host catalog using the native response shape.
Pagination is bounded and cursors are fenced to the exact catalog snapshot.
Native successes, other errors, configured or remote providers, and unscoped
requests remain native. If the complete provider catalog or its reasoning
defaults are unavailable, the original error is preserved. The recovery emits
only fixed diagnostic categories, without request contents or credentials.
Managed catalogs do not yet provide authoritative input modalities, so recovered
rows conservatively advertise text only; image or audio attachment controls may
be unavailable until that metadata is supported. Fixture and schema checks do
not establish acceptance in a running Desktop.

Recovery restores the persisted provider without preparing a new Send or a
provider change. It must not add a new-thread first-turn association fence:
unchanged-provider sends and retries intentionally pass through without an
operation token. The existing first-turn fence for a managed `thread/start`
and marked provider-change authorization remain unchanged.

An unmarked `turn/start` can also receive the exact native `thread not found:
<requested-id>` rejection after its executable session is unloaded while its
history remains persisted. The intermediary may recover only that rejection:
it reads the same persisted thread, requires `notLoaded` status and a non-OpenAI
provider admitted by the Host, and resumes with a candidate provider table.
Only an acknowledgement of the same idle thread, provider and model commits
the lease. It replays the original turn parameters once through native
permission checks and returns the result under the original request id.
Concurrent sends during recovery are rejected. Marked sends, unrelated native
errors, active/unknown states, identity mismatches and recovery failures are
not replayed. A replay rejection remains authoritative; an uncertain replay
result tells the user to check history rather than claiming nothing was sent.
This recovery does not establish why the original executable session unloaded,
and process-fixture evidence is not real Desktop acceptance.

Each successful discovery binds interception to the observed resource SHA-256.
A resource update between discovery and interception fails closed. The existing
operation-token validation, awaited admission, native permission checks,
credential isolation, execution acknowledgement and disposal fences remain.
Production and Vite development share this composition.

Managed-source account reads use the typed native account capability. The
resource parser resolves its exported service from the native account query;
the calling context verifies the resource and method before reading. A typed
failure never falls back to legacy POST or a cached account. Display-profile
adaptation and the separate Agent/Session transport remain separate capabilities;
neither gates composer submission. Their existing version restrictions are not
evidence that native submission is incompatible.

After building the Host, run
`node packages/cli/scripts/check-native-submission-resources.mjs --app /path/to/Codex.app`
for read-only resource verification, or pass `--resources-dir` for an existing
initial/primary resource directory. This verifies source compatibility and
reports resource hashes; it does not prove a native submission or account read.

On macOS, add `--verify-integrity` to check the installed App signature and
the declared SHA-256 archive headers. Discovery follows the split webview
archive when present. A structural mismatch identifies a missing or ambiguous
required capability. An unreadable resource or interrupted analysis leaves
compatibility undetermined. Verify a send separately using the submission
receipt and the target thread's turn history.

## Verification Boundaries

Session display snapshots are scoped by Host and thread (or the profile's new-chat
draft) and are presentation hints, not selection or submission authority. Confirmed
provider/model labels are stored even when effort or Fast metadata is still unknown.
Cached labels can occupy the disabled native loading seat; they cannot enable
selection or sending. Thread and configuration reads run concurrently, and the
model directory refresh does not block the confirmed selection display. Bounded
`composer-readiness` records in the launch journal identify native read, binding,
and control waits without including request or response contents.
The native permissions label is retained separately by Host, chat and locale.
When policy/configuration is pending, the known label replaces only the loading
placeholder; the native control still owns permission changes. A `permissions`
timing phase records the wait and restores the native trigger when it settles.
A live, bound local Composer can
supply a source tuple for ordinary native task creation when its provider, model,
effort and Fast value are all known and consistent with the Host binding. The admitted native task route carries that tuple through start and first turn;
explicit native choices take precedence. An ordinary fork with a matching live
source tuple carries it into the native fork and binds any managed credential to
the returned child. Missing or ambiguous source settings, remote targets and
unloaded source conversations do not have a verified inheritance seam. Independent agent sessions without a source
thread do not inherit from the visible Composer. Structural fixtures are not
proof of a native App flow.

Registry, selector, managed-service RPC, configuration and native transport tests
cover their individual contracts. Production package staging and a real isolated
`app://` composer flow are additionally required before claiming native usability.
Mock upstream request logs prove destination/authentication handling without
spending real model credentials; they do not prove an internal service login or
every model's compatibility with the conversation history.

Installed plugins use the normal scoped permission review for
`manager.settings.navigation-items` and `manager.content`. Until those grants
are accepted, their settings destinations may not be visible. Provider
readiness and permission to render a settings page are separate states.

The audited Desktop build also creates background title-generation threads
with its own model choice. Those requests do not originate from the composer
selection transaction; a global model fallback can select a model unsupported
by the default provider. Verified main-conversation routing does not establish
correct routing for every background request.

Initial managed-service startup isolates activation failures by plugin and
connected context-service dependency component. A failed component is drained
and disposed; independent components continue, without publishing failed
providers or changing persistent plugin enablement. Retry through a subsequent
activation. Invalid module declarations and dependency graphs still fail closed.
Installation/update transactions remain strict so a failed candidate can roll
back instead of replacing a working generation with a partial one.

The launcher records bounded startup diagnostics distinguishing timeout, spawn
error, early exit and preparation failure. These include elapsed time, the
declared startup budget and exit metadata when available, never child output,
arguments, environment, credentials or raw exception messages. Public managed
service diagnostic codes remain unchanged. Health probes cannot extend the
startup deadline. A generic `launch-failed` or a standalone startup measurement
alone does not establish a timeout or CPU-contention root cause.

Formal dependency pins, repository delivery gates, publication and explicit user
acceptance remain separate from an experimental local candidate.

## Encrypted reasoning recovery

Desktop and headless Channel launches use the same launch-scoped Responses
recovery transport. It preserves the configured provider ID, model and native
authentication. Config-backed routes override only
`model_providers.<id>.base_url` in the native request; managed routes retain
their existing credential lease. Non-Responses routes remain unchanged. No
installed application, persistent configuration or conversation history is
rewritten.

Native OpenAI traffic remains unchanged by default. The isolated experiment
`CORDISX_EXPERIMENTAL_NATIVE_OPENAI_RECOVERY=1` permits a recovery route only
when native account and, for ChatGPT, workspace routing are available. When
the native default provider is a separate service, `account/read` can return
no OpenAI account despite a valid login; in that case no OpenAI recovery route
is installed and a cross-provider request can still fail. In eligible headless
direct chats, an explicit provider selection uses the shared logical
continuation to fork the complete native history automatically. The original
thread remains; this does not implement same-ID migration. See the
[Channel settings guide](channel-cli.md#provider-model-effort-fast-and-project)
for eligibility and failure behavior.

Resuming an idle or unloaded managed thread refreshes its launch-scoped routing
lease even when the native client still recognizes its historical provider table.
This prevents a persisted old endpoint from bypassing encrypted-reasoning recovery.
The refresh preserves the selected provider, requested model and unrelated resume
options; native nullable defaults retain the persisted selection. Active threads,
explicit provider changes and alternate path/history resumes are not rewritten.

A stateless full-history request that contains encrypted reasoning may retry
once after an exact `invalid_encrypted_content` error (including a gateway's
`-4003` wrapper). HTTP 400 errors and SSE `response.failed` errors are handled.
Only encrypted reasoning items are excluded from the retry; visible messages,
model options and tool-call/result associations are retained. Recovery loses
the inaccessible opaque reasoning, not the visible conversation. Requests with
`previous_response_id` are not recovered because complete history cannot be
proven. Ordinary same-provider requests are never proactively sanitized.

SSE recovery is permitted only before any output item, text delta, tool event
or unknown event is forwarded. An exhausted retry, unrelated error, cancelled
request or partially delivered stream cannot trigger another replay. Unknown
SSE frames and oversized preludes pass through without recovery. The loopback
transport uses unguessable, fixed-upstream routes and bounded concurrency.
HTTP model request bodies have no fixed CordisX byte cap. The replay path
still buffers and parses the complete body when it examines encrypted history;
this does not remove upstream byte or model-context limits. Redirects are rejected rather than forwarding credentials to a
new destination. Routes and requests are retired with the launch.
Zstd-compressed requests retain their encoding on replay, and ordinary native
OpenAI request bodies are forwarded without configured-provider adaptation.

Transport and native-request composition checks do not establish real-provider
login, every model's history compatibility, or installed Desktop acceptance.
