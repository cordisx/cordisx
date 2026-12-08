# CordisX Web (independent manager candidate)

Status: implementation candidate. Publication, real Desktop validation and user
acceptance are separate gates. In Codex Desktop, clicking the bottom-left rail
CordisX icon (positioned directly above the circular `额度` / usage quota ring)
embeds this live loopback `webOrigin` Web Manager inside a keep-alive in-app
modal popup on any route (including `新聊天`), with an **Open in browser**
(`在浏览器中打开`) action and inline retry/URL fallback. Local loopback listeners
allow Desktop and loopback `frame-ancestors` for in-app modal framing, whereas
explicit network deployments (`publicOrigin`) enforce `X-Frame-Options: DENY`
and `frame-ancestors 'none'`. If the in-app entry is ever unavailable after an
upstream Host UI change, inspect `webOrigin` via `cordisx status` or
`cordisx status codex default --json` and open `http://127.0.0.1:<port>/manager`
directly in a browser.
The Web gateway supports macOS and Linux. On Windows, service mode still starts,
but Web is unavailable because private entry-file ACLs have not been verified.

The independent manager is a browser client of one existing profile owner.
It uses the same management RPC for plugin/source operations and shared model
service configuration, with revision checks and write-only model credentials.
When exactly one admitted App renderer is available, plugin configuration and
service configuration use its existing schema validation and transactional
apply/rollback path. A renderer that cannot be identified is unavailable.

In service mode, the owner starts the Web gateway in the same process by
default. For a local gateway, the startup result includes `webOrigin` and a direct
`webEntry` URL. Open this address directly without a temporary entry; the local
service retains it across owner restarts. Status reports the origin, and the
gateway stops when the service stops.
Set `CORDISX_WEB_ENABLED=0` on service startup to disable Web. Service status
reports Web as `ready`, `disabled`, or `unavailable`. If a running Web listener
fails, the service continues running and reports Web as `unavailable`; restart
the service to restore it.

```bash
cordisx start --mode service
cordisx web                             # open the running service's Web client
cordisx web --print-url                 # local direct address
cordisx start --mode app                # start the configured App client
cordisx status --mode service
cordisx stop --mode service
```

`cordisx web` opens the existing service-owned gateway; it does not start a
service or a separate gateway. Opening it on another device requires the
network deployment described below, which uses an authorized temporary entry.
When the configured default App is Codex, its App client starts or reuses the
matching profile service.
The existing `manager` commands remain available. When targeting a service owner,
`manager` opens its existing gateway, and `manager stop` cannot stop it separately.
It also cannot start a separate gateway when the service has disabled Web.
For a Desktop owner, these commands still manage a separate gateway:

```bash
cordisx manager                         # open the browser
cordisx manager open --profile default
cordisx manager start --profile default  # reuse or start the Desktop gateway
cordisx manager status --profile default
cordisx manager stop --profile default   # Desktop gateway only
```

`web` and `manager` are reserved top-level commands. An adapter with either name
must use the explicit `cordisx start <adapter>` form.

The profile owner must already be running before `manager` opens it. A
service-attached Codex client reuses the service owner. After a service restart,
an open page can reconnect using its tab handle and HttpOnly cookie while its
stored recovery grant is valid. The eight-hour recovery window renews while the
page is active. A Desktop owner still uses a shorter in-memory grant. A
replacement waits briefly for the previous gateway to exit and fails if
retirement is unconfirmed.

An owner-private adapter admission primitive can reserve its attached cohort,
reject new grants and fence remaining peers after a disconnect. Service-attached
Codex clients use the associated lifecycle and policy handoffs; this does not
establish support for every adapter or permission family.

The manager entry loads the existing Host Manager and its registered plugin
pages. While the owner connection is starting, primary browse pages show a
disabled search control and loading results. Navigation remains usable; search
becomes available after the owner admits the page.

Eligible service and Desktop owners can project initial
capability-free v1 package graphs and host-owned v14/v15/v16 managed backends whose
only declared renderer capability is UI extension rendering. These packages
must have no durable documents or entity templates and must have a verified
browser graph. In service mode, their plugin configuration must be empty. An
eligible Desktop owner can also project nonempty installed-plugin configuration
when exactly one admitted Desktop renderer proves the same plugin generation
and a schema classifies every projected field. Only declared non-sensitive
values are copied. For a service-free, capability-free v1 package, declared
live primitive fields and bounded arrays of primitive values may also be saved
after the owner verifies the Desktop seat, durable readback, and each admitted
Manager's adoption. Existing private fields remain in owner storage when ordinary
fields are saved. Editing those private fields and other field types remains
unavailable. A Desktop
seat change retires pages using this projection, and a new page requires a fresh
proof. Each Manager receives only matching existing Manager UI permissions.
Managed-service reads and subscriptions are available; the service owner can
coordinate an explicit login or logout across admitted Managers. Logout is
unavailable while affected terminal or managed-service clients hold leases.
For a compatible service source, the service owner can also read and enable or
disable an account. It reserves affected service clients, validates the exact
operation plan and account revision, confirms the result with a fresh read, and
waits for admitted Manager pages to adopt the account projection. An unconfirmed
result is not replayed. This path does not yet coordinate native adapters or
enable OAuth.
When initial service sources are still being adopted, the owner waits before
taking the Manager's profile fences; admission remains bounded and stops when
the page disconnects.
Desktop login and dynamic changes to those managed packages remain unavailable.
The service owner and an eligible Desktop owner can change an unrelated
capability-free v1 package while admitted Manager pages retain their projected
identities; the Desktop owner also coordinates its ready renderer seats. Manager
controls can enable or disable owner-verified packages with empty configuration,
or a Desktop-proved non-sensitive live configuration. Uninstall remains limited
to empty configuration. After a Desktop generation change, the owner reproves
the redacted configuration before admitting a new page or accepting another
write. In service mode, the Marketplace can also install or update eligible
service-free browser graphs after permission review. Other plugin graphs and
managed-package changes remain restricted. The owner waits for the participating pages'
receipts and holds outstanding subscription results until service continuity is
confirmed. If a participant
disconnects or continuity cannot be confirmed, affected pages are retired and
the operation may require reconciliation. The installed managed packages remain
read-only in these Manager pages.

The service owner also protects [active terminal leases](terminal-model-services.md#select-an-existing-plugin-service)
and in-flight plugin-backed model API requests during plugin changes. Native
adapter synchronization is not yet included in that guard.

A Desktop owner must own the profile exclusively, have a ready Desktop renderer
and not be in attach mode. On macOS or Linux, either owner can project one
configured Channel archive when its staged browser graph has an initial
stylesheet and its live service owner matches. An existing source-specific
Manager UI permission or a separate one-tab review is required. In service mode,
an explicit user decision can persist, deny or reset the selected Channel's two
Manager UI permissions. The owner verifies the decision and waits for admitted
Manager pages to adopt it; unaccounted renderers prevent the change. Desktop
and external adapter consumers are not yet included. The exact
published Channel 0.1.7 archive is supported as a read-only legacy view: its
static stylesheet is recovered into the verified same-origin graph, but that
version cannot negotiate the configuration facade. Other legacy graphs without
an initial stylesheet are not admitted. A compatible service owner and Channel
version can also expose the existing connection form for a resolved account's display
name and reception selectors, and can rotate a Feishu/Lark credential within
that Host-owned form. When the Host advertises credentialed creation and the
Channel plugin supports it, the page can also create a Feishu/Lark connection
with a resolved tenant. The eligible Desktop owner remains read-only. Channel
policies, logs and sessions
are not available through this restricted page. Disabled configured plugins can
coexist with the Channel and appear by ID with no configuration or lifecycle
actions; their source and credentials stay with the owner. An eligible, service-free
configured archive with no declared capabilities, durable documents, or entity
templates can also contribute Manager pages through its verified browser graph.
The service owner requires an empty plugin configuration. An eligible Desktop
owner can project non-sensitive fields after proving the native configuration
and can save declared live primitive fields and bounded primitive arrays. The
owner retains private fields and confirms the stored revision and adoption by
each Manager page. Existing matching permissions are projected to a
session-local identity. In service mode, an explicit user decision can
persist, deny, or reset the selected configured archive’s two Manager UI
permissions. The owner verifies each page’s source and archive and waits for
all admitted Manager pages to adopt the change. It rechecks the effective
configuration and selected archive during the write; a changed input fences
the pages and may require reconciliation. Unaccounted renderers prevent the
change; Desktop and external adapter consumers are not yet included. Other
plugin configuration, credential editing, and lifecycle operations remain unavailable. A
plugin whose activation fails is shown as
failed without disconnecting the Manager. An identifiable configured plugin
that requires currently unsupported configuration or capabilities is also
shown as unavailable without loading its browser module or exposing its
configuration, credentials, or source. Its lifecycle actions remain disabled;
invalid or stale owner identities still prevent admission. Real adapter startup and recovery
after an uncertain result are not yet supported. The isolated browser tests do
not constitute real Codex App validation.

A verified installed package that the standalone Manager cannot project may be
shown as unavailable. This includes service-free packages and supported managed
packages with unprojectable configuration or dependencies. A Desktop owner can
isolate a package whose configuration proof is unavailable while the same
owner and Desktop seat remain current; loss of that authority prevents admission.
Their activation records remain intact, while their browser graphs and configuration
are not projected. When the service owner enables coordinated installed-policy
review, an authenticated Web page can view and change supported V2 runtime,
exact-request, and Host DOM policies for verified enabled packages. The service
persists each decision and synchronizes connected policy consumers. The
placeholder does not load plugin code or receive one-time runtime authority.
Other permission families and disabled-plugin settings remain outside this projection.
A supported managed backend continues under its owner. Other
unsupported packages with services, durable documents, or entity templates still
prevent admission.

The experimental Host page in service mode and the eligible Desktop mode can
read and save shared model-service declarations through the
existing Manager form when the owner advertises the safe-write contract. The
Desktop path depends on its native settings authority being ready. Edits use the
owner's revision and credential protection; they retain the app-restart apply
semantics described below. An edit started against an older revision is rejected
if another client changes the declarations first. Other independent Manager
pages refresh these declarations while idle; an open edit retains its draft.

A Codex service owner also reads the selected profile's configured local model
catalogs for the existing Model services page. These provider and model names
are read-only and refreshed from the owner; connection details, credentials,
and catalog paths remain private. Listing a model does not establish a live
provider connection or enable selection through a native adapter.

A verified service-free browser graph can use the service model and task
catalogs, task content reads, creation and control, and turn submission and control
under its declared permissions. These supported capabilities may be approved
during Web installation. Only model and task catalog reads can run while the
candidate is being staged; other operations are available only after admission.
Task control uses a one-time approval for the selected task.
Other required runtime capabilities and unsupported plugin graphs are not
admitted by this path.

While a standalone Manager page is attached, installed-package plugin and
service configuration writers use the same profile fence as Manager admission.
Pending configuration candidates prevent admission; a confirmed change outside
that fence retires the affected page. The managed-service startup configuration
for the selected app and profile must also match the value used when the owner
started. Changes to that startup input are fenced while a Manager is attached;
when the value already differs, the owner must be restarted or the previous value
restored before a new page can attach. These checks do not project private
startup values into the browser. Installed-package configuration writes remain
unavailable while the fence is held, except for the coordinated Desktop subset
described above. The separate, explicitly coordinated configured-Channel
service update retains its existing owner and receipt checks.

By default, Web and managed console gateways listen only on loopback.
Web communicates with the owner through its private management socket.
An optional deployment file adds explicitly configured browser-facing listeners.
This network mode remains a candidate; it has not been verified on a remote device.
Non-loopback browser origins require HTTPS. Without direct TLS, listeners must
bind to loopback behind a TLS reverse proxy; local loopback access may use HTTP.

## Optional network deployment

For an HTTPS reverse proxy, a deployment file can route the public Manager and
console hostnames to one loopback listener:

```json
{
  "publicOrigin": "https://manager.example.test",
  "consoleOrigins": { "template": "https://{view}.console.example.test" },
  "listeners": [{ "host": "127.0.0.1", "port": 8787 }]
}
```

```bash
CORDISX_WEB_DEPLOYMENT=./manager-deployment.json cordisx start --mode service
```

The service reads this setting on startup; restart the service to change the deployment.
For a Desktop owner, start the owner first and select the same file when starting
its separate gateway:

```bash
cordisx manager start --profile default --deployment ./manager-deployment.json
cordisx manager open --profile default --print-url
```

Configure wildcard DNS, the proxy's TLS certificate, and forwarding for the
Manager and console hostnames. The proxy must preserve the browser's `Host`
(including its port) and `Origin` headers. The `{view}` placeholder is a
fresh hostname label for each console view. The optional `{slot}` placeholder
selects an owner console slot. An explicit array of templates may be used
instead, with exactly one per owner slot. If `consoleOrigins` is omitted, the
Manager remains available but embedded service consoles are unavailable.

For direct TLS, bind the chosen address and supply certificate and private-key
files in the deployment file. Relative file paths are resolved from that file:

```json
{
  "publicOrigin": "https://manager.example.test:8443",
  "consoleOrigins": { "template": "https://{view}.console.example.test:8443" },
  "listeners": [{ "host": "0.0.0.0", "port": 8443 }],
  "tls": { "certificateFile": "cert.pem", "privateKeyFile": "key.pem" }
}
```

Templates may also use `{port}` and `firstPort`; listeners can similarly
specify `firstPort` and `count`. The certificate must cover the Manager and
the wildcard console hostnames. A Manager can use an IP address, but embedded
consoles currently require DNS names that provide a fresh hostname per view.
Browsers require a secure context for the Manager's Service Worker, so a
non-loopback HTTP URL may not work without browser-specific trust configuration.
When the browser is not in a secure context and does not provide a Service
Worker, the Manager explains how to use HTTPS or a local address before
exchanging a one-time entry or recovery grant.

The configured Manager and each console use distinct origins. The Manager's
`frame-src` permits the configured console origins; the gateway preserves the
service's `frame-ancestors` and `X-Frame-Options` restrictions. Service
cookies stay in the ingress; each browser view gets a separate origin-scoped
credential. Configure the service to permit the Manager origin
when needed. CORS and iframe embedding are separate browser policies.

A running gateway is reused when no deployment file is specified. A different
explicit deployment is rejected until the owning gateway is restarted. In service
mode, restarting the service changes both the gateway and owner together.

## Browser sessions

The gateway verifies the owner’s startup bundle before serving it. A compatible
resource worker can receive the pre-compressed Brotli representation and check
its decoded length, while older workers and browsers without Brotli support
receive uncompressed bytes.

Opening the ordinary local address creates a separate browser session without
an entry link. Explicitly deployed network gateways use a 60-second bootstrap
in the URL fragment; it is exchanged for a separate session token and removed
from the address bar. If that exchange is interrupted, the same tab may retry
its temporary attempt until the session first makes an authenticated request;
the previous session must retire before a replacement is issued. The Manager
keeps its session token in memory. On refresh, a tab-local handle and an
HttpOnly cookie can authorize a new session after the owner confirms retirement
of the old renderer.
If the initial renderer open is temporarily unavailable before any user
operation, the page makes one recovery attempt after confirmed retirement. If
it remains unavailable, the page offers a refresh.
If the browser loses the unload request, the authenticated replacement requests
that retirement itself. If recovery is interrupted before the replacement makes
its first authenticated request, the same tab can retry briefly; the owner must
also confirm retirement of any intermediate session. A duplicated tab carrying
the same recovery handle replaces the previous session; open a new manager
entry for an independent tab.
This includes a hard reload, where the fixed resource worker reclaims the page
before the new authenticated session binds. Requests still queued before owner
admission are cancelled rather than treated as dispatched writes.
If an admitted, idle Manager page loses its lifecycle poll connection, it can
continue when the gateway confirms that the poll was sealed before dispatch or
completed without offering a command, and the owner confirms the same renderer.
This recovery is bounded. Otherwise, the same tab may request a refresh using
its short-lived recovery grant; the owner must confirm that the old renderer
and its resources have retired before admitting a replacement. Writes and
lifecycle commands are not replayed. Explicit denial, an in-flight write, or an
unconfirmed result still prevents this recovery.
The tab retries a safe transport interruption with bounded backoff. A
service-owned Web grant is valid for up to eight hours and renews while the page
is active; a Desktop-owned grant remains in memory for up to five minutes after
retirement. A missing or expired grant or cookie requires a new browser session.
If the response to the one-time Marketplace startup migration is lost while a
tab is leaving, that tab may request recovery without replaying the migration.
The owner must still confirm that the previous renderer and any write have
retired; an unconfirmed write continues to block recovery.
If a persistent permission response is lost during navigation, the same tab can
recover only after the owner confirms retirement; the new page then reads the
current policy without replaying the write.
The Host page also restores supported navigation destinations within that tab.
Route parameters and unsaved form inputs are not stored; a transient edit page
returns to a main section after refresh. Changed shared model-service and Channel
connection forms ask the browser to warn before the page is refreshed or closed.
If a write or lifecycle transaction is in progress, retirement is uncertain, or
browser storage is unavailable, open a new manager entry and check any uncertain
operation before retrying. When its resource worker loses its in-memory binding,
an idle renderer may rebind only after the owner confirms that the same session
remains current; concurrent lifecycle work or an uncertain health check instead
retires the renderer. A session expires after eight hours of inactivity or when
the manager exits. Browser origin
checks and Host header checks fence management requests; no API key is placed in
the URL. The command asks the OS to open the default browser. Explicit network
deployments use a temporary private entry file and bootstrap URL. On macOS and
Linux, the file is kept in a mode-0700 directory with mode-0600 permissions until
exchange, expiry or shutdown; this separates OS users, not processes running as
the same user. A successful opener command does not prove the page opened. On a terminal without a graphical
launcher, use `cordisx web --print-url` or `cordisx manager open --print-url`.
The local result is the ordinary direct address; a network deployment's temporary
URL is a credential and should be shared only with the device being authorized.
Closing the tab clears its
browser storage but does not stop Web. Stop the service to retire its gateway, or
use `manager stop` for a separate Desktop gateway.

The Manager reuses the existing model-service and Marketplace pages. The
owner-advertised capabilities and eligibility limits above determine which
plugin actions and settings are available. Busy, stale or uncertain permission
reviews are not automatically retried. Eligible managed services can expose
owner-coordinated login; methods requiring terminal input or a displayed code
remain unavailable. A synthetic service verifies the bridge; a real provider
login has not yet been verified.

The independent Host renderer evaluates public Marketplace trust records only.
Other trust authorities remain unavailable there until the owner can project
their verified results without exposing private source identities. Existing
owner-approved plugin permissions are not changed by this restriction.

For a running Channel service with a verified profile owner, the sidecar's
existing credential API supports an active package or a configured archive
whose distribution, staged identity, configuration selection, and live
service still match the owner's startup selection. It offers Feishu/Lark
credential creation and rotation, tenant resolution, and connection enablement.
The user enters and confirms credentials; the Host validates and stores them
without reading them back into the page. The configured archive path has been
exercised with a real isolated Channel service and a simulator; separate
synthetic credentials exercise the write and recovery transactions. Real
Feishu/Lark credentials have not been used in validation. This API is separate
from the owner-bound operations exposed by the restricted Channel page below.
Unverified direct entries, other adapters, connection deletion, and remaining
Channel management features are unavailable.

The experimental service-owner composition projects an exact configured
Channel archive and its already-running service into renderer sessions. It
forwards only matching existing Manager UI policies. The connection form may
save ordinary settings, rotate a credential for a resolved Feishu/Lark account,
and create a connection when credentialed creation is advertised. These use
owner-bound bridges. Credential values and private references
are not returned to the plugin-facing facade or stored in browser storage.
When the owner explicitly advertises coordinated connection control, a
compatible Channel page also uses its existing header action to enable or
disable a resolved connection. A separate advertised capability also permits
reconnecting an enabled, resolved connection. The owner confirms the new service
generation without changing the configuration revision.
The owner retires private drafts with the renderer; an unconfirmed cleanup or
write keeps subsequent mutation coordination closed. A two-page test exercises the
compiled service owner, actual isolated Codex app-server, authenticated sidecar,
refresh, profile write fences and owner restart with an isolated simulator.
An additional browser test exercises the credential form and owner handoff with
a synthetic validator and an in-memory credential store. These do not validate
real Channel credentials, the current user's profile,
the native Desktop renderer or another adapter. The exact published Channel
0.1.7 archive remains read-only; its connection form and credential rotation are
unavailable until a compatible Channel version is installed. Other archives
without an initial Channel stylesheet are unavailable, and permissions from
another source are not reused.

The originating Manager reserves the owner lifecycle and all admitted Manager
sessions before a connection settings, enable/disable, reconnect, or credential write. The owner drains
their old reads, verifies the new service generation and sends a redacted view
to the other Managers. It reports success only after they confirm adoption.
Those pages retain unsaved form values and require review when their underlying
revision changes. An unadmitted Manager or an unaccounted adapter still makes
the write unavailable; a lost receipt after dispatch requires reconciliation.
The originating page adopts the confirmed connection state before reporting
success and does not automatically retry an uncertain action.
This handoff covers the restricted Channel page, not other clients or general
permission and configuration synchronization.
The owner compares a form save with its current redacted configuration and
accepts changes to the display name and reception selectors of at most one
resolved connection. Other configuration fields remain unchanged; credential
rotation uses the separate private transaction. A stale revision is rejected.

When the owner-selected Channel has no matching UI allow, its Manager entry can
lead to a Host permission review. The user may allow the navigation entry and
page body separately. Each dialog identifies the verified archive version and
digest and defaults to denial. A one-time decision is limited to that tab and
requires a new review after refresh, renderer retirement or owner loss. An
eligible service owner can also coordinate a persistent decision across its
admitted Managers. An existing denial is not overridden without a new review.

If the configured owner check fails before an action is dispatched, the action
is unavailable and can be retried after the exact archive, configuration and
running service match again. A failure after an action begins may have changed
state and requires reconciliation rather than an automatic retry.

In service mode, the older sidecar credential API's Channel commit, tenant
resolution, or enablement is unavailable while any standalone Manager renderer
is open, because its drafts and pending writes cannot yet be handed off safely.
The Host-owned form uses the separate originating-Manager handoff above.
With no Manager renderer open, the owner reserves the renderer lifecycle and
blocks new admissions before the write. It refuses the operation if an attached
peer is outside the Manager registry. An uncertain result keeps coordination
closed until the owner is reconciled. This is not yet a barrier for all native
or external configuration writers.

The same draft protection applies to sidecar-originated permission reviews in
service mode. With no Manager renderer open, the owner reserves the lifecycle,
applies the review exclusively and reads back the committed activation before
admitting another renderer. An uncertain review keeps coordination closed.
Other permission writers and native or external consumers are not yet covered
by a profile-wide barrier.

The service owner can borrow its held permission fence for one exact Channel
Manager UI policy change while keeping other profile and Home changes excluded.
It verifies the signed user decision, resolves the renderer-scoped identity to
the owner source and reads back the policy before each admitted Manager adopts
it. The reservation rejects an unaccounted renderer; the service owner has no
non-renderer consumer of these two UI policies. A missing or stale receipt, or
an unconfirmed release, fences the handoff and can require reconciliation. The
Host permission detail can reset a persistent allow or denial to `ask` under
the same barrier. Desktop and external adapters do not yet participate in
this persistent-policy handoff.

On macOS and Linux, an experimental service-mode renderer or an eligible
Desktop renderer holds profile-scoped fences while its
startup snapshot is in use. Current Home
configuration writers reject changes to that profile's persisted permissions
and selected configured-plugin or service configuration until its Manager
renderers retire. A change that affects only another profile remains available.
A rejected write has not been published and can be retried after closing the
Manager. Older or non-cooperating writers, Windows, package-owned configuration,
external archive changes and other consumers are not synchronized by these
fences.

Renderer revocation waits for any pending bootstrap, configuration and policy
checks, owner graph leases, dispatched writes and profile fences to finish
retiring before it acknowledges the close. Dispatched reads also finish
before their renderer's profile fences are released. A write still in flight when its renderer disconnects
has an uncertain outcome; its profile fences stay held until that write settles.
New admissions and coordinated sidecar writes remain unavailable during that
cleanup; an unconfirmed result keeps them closed.
If initial bootstrap fails while assembling the owner graph, its renderer is
revoked; a new session can join only after the old session has finished cleanup.
A dispatched Manager write whose result is lost also fences the other Manager
sessions until the owner is reconciled.

Model-service changes retain the current Host's app-restart apply semantics.
The manager permits saving only when the active model-service authority reports
the explicit safe-write contract; an older owner without that capability remains
read-only even if its package version looks current. Every save rechecks the
capability against the same owner generation. A persistence result that may
have occurred after publication remains uncertain until the user reads back.
Environment variables may be read dynamically by other clients or plugins, so
removing a service retains its key variable for separate, deliberate cleanup.
Individual removal of a key while retaining its service is also not exposed by
the existing model-service contract. Rotating an existing key affects any other
consumer of that environment variable.

The caller must inspect an `unknown` outcome before retrying any change. A page
refresh does not authorize blind retries. Running status and backend data do not
prove the Codex Desktop or Claude Code client's current connection or model.

### Browser routes and recovery across updates

The Web Manager uses standard paths under `/manager/`. Use the mounted Host navigation handle to resolve links for registered routes. A conversation link includes the provider and session identifiers along with a source locator. Opening it performs the normal session exchange and authorization checks. Do not include plugin titles, drafts, messages, authorization grants, or startup tokens in a link.

Even a healthy listener can serve an error screen to a single disconnected tab. First check the owner process and generation. Then inspect the affected document's readiness, its renderer open/admission result, and whether the expected model list or conversation actually loaded. Record request types, status codes, and worker scopes, but omit tokens, cookies, request bodies, and message text.

For an authenticated `/api/renderer/open` response with HTTP 503, capture the
`x-cordisx-renderer-open-reason` header. Clients still receive the
`RENDERER_UNAVAILABLE` error in the body. An older owner can return
`owner-refused`, and an older gateway may omit the header entirely. Record
only the request type, status, and fixed reason.

Run the production browser tests against the freshly built CLI when the packaged
Manager returns HTTP 503 during renderer open. Compare the renderer's static
imports with the assets in both `dist` and the npm tarball. A source-linked
preview can resolve a stylesheet missing from the installed CLI. If plugin
lifecycle operations are refused after the renderer opens, compare the owner
snapshot with an independent disk read in an isolated fixture. Check that
cloning preserves dictionary prototypes and property presence. Record the
comparison result without logging configuration values.

| Open reason                                                                           | Interpretation and recovery                                                                                                                      |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `renderer-capacity` / `pending-open-capacity`                                         | All renderer slots or all slots waiting for retirement are occupied, respectively. Open again after a slot is released.                          |
| `legacy-tombstone-capacity` / `timed-tombstone-capacity` / `revocation-window-fenced` | Replay protection is at its limit or within a reserved revocation window. Retrying the page does not erase these records.                        |
| `mutation-reserved` / `retirement-pending`                                            | A temporary owner operation is in progress. Try opening once it finishes.                                                                        |
| `write-unconfirmed` / `retirement-unconfirmed` / `mutation-fenced`                    | The owner has fenced admissions. Reconcile the write, resource release, or lifecycle transition with its owner before recovering the generation. |
| `owner-result-unknown` / `owner-reply-invalid`                                        | The gateway received no trustworthy open result. It keeps the attempt until that same browser session retires.                                   |

Older root-scoped workers can remain active while another tab is open. They accept messages from a root document but ignore documents opened directly at Manager paths. A new worker in the same scope then waits for the older tabs. On direct navigation, the Host now prepares a dedicated `/manager/` worker before requesting a renderer session, and the document can reload once to adopt that worker. Existing tabs retain their own controllers. A tab already showing a terminal error in the older client needs one reload to obtain the repaired startup code.

During a development update, keep both a model-services page and a test conversation open. Verify that after each update, each tab returns to the same path, the actual data reappears, and an existing exact grant still applies. A pending or uncertain write must be reconciled through its owner. A reload never replays a task submission or settles an unknown result.

### Measure standalone Manager first content

Measure HTML response start, renderer open, authenticated bootstrap, the resource worker bundle fetch, renderer ready, and the appearance of a real record or an owner-confirmed empty state. Use the same route, browser, viewport, and isolated profile for cold navigation, reload, and a second tab. A fast HTML shell can still precede several seconds of setup. A two-session list test distinguishes reopening the entire plugin page from refreshing its data.

To diagnose a slow fifth or sixth tab, leave the existing Manager pages open in
one browser profile on the same HTTP/1.1 origin. Compare when the browser issues
`/api/renderer/admit` with when it reaches the gateway. Check how many
`/api/renderer/poll` requests are still open. A step close to 15 seconds can
indicate that long polls occupy the origin's HTTP connections.

For managed-service observations, inspect `next`, `pull`, `closed` and `startupNext` in the browser network trace. With `Prefer: respond-async`, the gateway can return HTTP 202 while the original observation is pending. Follow-up reads must carry the same renderer session, channel, request ID and payload. The owner subscribes once. Fresh requests for the same observation can occupy HTTP/1.1 connections and delay unrelated page admission. Measure time to the first real row across repeated reloads and multiple tabs.

The first poll has a 350 ms server wait so admission can receive its synchronize
command. Once admitted, one visible page at a time can hold a 15 s poll under
an origin-scoped Web Lock. Other pages, including hidden pages, take turns
polling with 350 ms server waits. If Web Locks are unavailable, the lock request
is rejected, or the short-poll lock stays occupied for 2 s, the page polls
independently with a 750 ms server wait. Each tab keeps its own renderer,
credentials, sequence and receipts. Transport failure after dispatch still
requires owner confirmation before the tab can poll again.

For a regression check, keep six test renderers open, open another page, and
issue an ordinary read. Deliver a lifecycle command to each test renderer and
verify one acknowledgement per command. Repeat with Web Locks unavailable and
with both scheduling locks held by another test page. Record timings and
counts only.

A loopback sidecar and its authenticated owner can negotiate reuse of one immutable Host runtime. Each tab receives a newly composed launch tied to its own renderer and current plugin generation. The first connection transfers the verified Host code; subsequent matches transfer only the private launch. A different digest requires fresh Host code. Older peers retain the full bundle exchange. Never cache renderer grants, graph leases, service lists, or user content across tabs. After a package update, check a model-services page and a conversation in separate tabs, including the current grants and their exact scopes.

To investigate memory growth, open seven tabs against an isolated owner, refresh
three of them, and then retire every renderer. After each phase, record RSS,
V8 `heapUsed` and `arrayBuffers` for the same owner generation. RSS includes
memory outside the JavaScript heap. Keep traffic and page data synthetic when
sampling allocations. For Host-code negotiation, verify that each tab receives
the same immutable core and a distinct launch, and that `GET` and `HEAD` agree
on the complete byte length. Cover concurrent cold opens, a changed runtime
digest and a peer using the full-envelope format. Keep cookies, tokens, source
strings, message text and heap dumps out of shared diagnostics.

Compare memory before and after a major garbage collection in a disposable test
process to distinguish allocation spikes from objects retained by live
references. In Node 22, byte-length and prefix checks on a composed multilingual
Host bundle can each flatten a full two-byte string. Measure and encode the
immutable Host code and private launch separately, enforcing their combined
byte limit.

For slow renderer bootstrap, time the owner's configuration, profile inputs,
permission policies and installed package composition independently. Count
each read from preparation through completion. Use disposable package copies
if the version under test repairs file modes during a read.

A warm owner reads and hashes current package files and checks the complete
browser graph. It reuses semantic validation after a successful package read
with matching byte evidence. Requests that arrive after a read starts wait
for a fresh check. To test for regressions, replace same-length bytes outside
the Host, add an undeclared file, change package permissions and open multiple
tabs while a read is pending. Keep paths, contents and permission records out
of shared timing reports.
