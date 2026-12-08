# Use native runtimes with CordisX model services

Codex CLI model-service selection is available from Host beta.37; the additional
runtime paths require a Host version that includes them. Plugin service selection
requires a compatible running Host; shared declarations can launch the CLI
without a desktop App.
For HTTP clients that need plugin services without a local Agent, use
[standalone services](standalone-services.md).

`cordisx cli` launches the selected native CLI with inherited terminal input and
output. Its initial default is Codex. CordisX does not modify the native
executable or rewrite the client's global configuration. When Codex is selected,
its terminal UI, tools, approval controls, `exec`, `resume`, and `fork` remain
available.

## Unified start command

```sh
cordisx cli --set-default-runtime agy
cordisx cli --show-default-runtime
cordisx start --mode cli
cordisx cli codex -- --version
cordisx start -s aiden -m gpt-6.1-sol
cordisx start --mode cli -s aiden -m gpt-6.1-sol
cordisx start --mode cli claude-code -s aiden -m gpt-6.1-sol
cordisx start --mode cli agy -s SERVICE -m MODEL
cordisx start --mode cli dsh -s SERVICE -m MODEL -- headless 'Explain this project'
cordisx start --mode app agy --service SERVICE
cordisx start --mode app dsh
cordisx start --mode cli --list
```

`-M` is the short form of `--mode`, for example `cordisx start -M cli -s aiden -m gpt-6.1-sol`.
`--mode app` is the default. App mode keeps the configured default app/profile;
for Codex, explicit service/model selection targets new drafts and does not move
an existing chat to a different service. `start` stays idempotent: a running
instance with different launch options is never restarted implicitly.
Set the CordisX home default runtime with `cordisx cli --set-default-runtime agy`
and inspect it with `cordisx cli --show-default-runtime`. Supported values are
`codex`, `claude-code`, `agy`, and `dsh`. Stored as `CORDISX_DEFAULT_RUNTIME`
under `environmentVariables` in the existing `config.json`, this setting defaults
to Codex when unconfigured and applies to future CLI launches and new Channel
bindings unless a runtime is explicitly selected. Existing bindings retain
their runtime, and App launches retain their own configuration. Older Hosts
accept and preserve this entry without applying the new default. External
Channel runtimes still require compatible providers and models, project
authorization, and the separate runtime-permission choice.

Older Hosts preserve the setting during routine configuration updates, but
their environment-variable editor can remove it if it is omitted from the
saved list.

The default selects only the runtime. `-s`/`-m` mean `--service`/`--model` and
must be supplied together when selecting a CordisX model service for a launch.
When omitted, the native client's own configuration and authentication apply.
CordisX checks that the selected executable is available at launch time.
Arguments after `--` belong to the selected client. `--profile` selects an
existing CordisX Codex service profile, while client profile arguments belong
after `--`.

CLI processes have separate terminal sessions and can reuse the same selected
CordisX gateway. Starting two terminals never restarts two Host services.

## Progressive plugin readiness

From Host beta.40, an admitted startup provider can appear before its service or
catalog is ready. Explicit CLI selection waits for that exact provider/model and
the applicable always-required capabilities within one finite startup budget.
A missing model, authentication requirement, failed capability, or timeout
reports unavailability; the wrapper does not fall back to another provider.
Cancelling the caller ends only its wait, leaving shared service preparation
under its existing owner. Credential leases are acquired only after readiness.
See [progressive startup](progressive-startup.md).

## Shared model services

CLI selection also reads the existing
[shared model-service declarations](shared-model-services.md). It reuses service
validation, per-app model lists and configured auth environment without writing
`config.toml`, Claude settings, or changing the desktop default. These services
need no running desktop Host. Codex requires `openai-responses`; Claude Code
requires `anthropic-messages`. A disabled service, unsupported protocol, missing
key or unknown model is rejected before the client starts.

Antigravity CLI supports Gemini and OpenAI Chat Completions gateways; its ACP
mode supports the Gemini protocol only. Gateway launches require CLI 1.2.15 or
later, or 1.3.0 or later for ACP, an HTTPS endpoint and a compatible policy.
The App requires version 2.15.0 or later. Managed App profiles (`cordisx start | status | restart | stop agy [profile]`)
pair with the background `service-owner`, run a profile-scoped local multi-provider
HTTPS gateway (`cordisx/active` plus `<serviceId>/<modelId>`), support live
hot-switching via `cordisx agy provider get|set|list`, and provide in-app
CordisX Web Manager and provider-switcher entrypoints via both a native MCP App
and loopback Electron CDP injection; see [Managed Antigravity Desktop](agy-managed-desktop.md).
Legacy single-service launches remain available via `cordisx run agy -s SERVICE`.
An already-running unmanaged App is never killed or restarted. Administrator gateway
policy takes precedence; conflicting policy prevents an explicitly selected service
from starting.

For a selected App service or managed profile gateway, CordisX preserves the
login-shell environment and pins the gateway (along with local CA trust variables
for managed loopback HTTPS gateways) after reading it so that older shell exports
cannot override the selected service. `PATH` and proxy settings remain available
to the App, and changes to the shell environment take effect on the next launch.
CordisX also keeps a non-secret shell helper in its runtime directory while the
App may need it. If the App's shell-environment contract cannot be verified,
service selection fails before launch rather than silently using another gateway.
This revision audits the shell integration shipped with Antigravity App 2.36.0
through 2.38.0; other builds must contain a matching audited integration.

DeepSeek Harness accepts the supported declared provider protocols through its
`headless` and `acp` profiles, and an explicit `--patch` cannot override a
selected CordisX service. The shipped CLI does not include an interactive TUI
profile. DSH Web and Desktop manage their own profiles and providers, and this
integration does not import or overwrite those provider lists. Running
`cordisx start --mode app dsh` opens the installed Desktop App with its existing
profile, where you can choose a provider and model. For a custom installation,
you can use `--executable`. DSH also supports
[providers supplied through a home patch](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/providers.md#providers-supplied-by-a-deployment),
which affects all DSH profiles and is not automatically changed here.

Install a missing runtime using its official instructions: [Claude Code](https://code.claude.com/docs/en/setup),
[Antigravity CLI](https://antigravity.google/docs/cli-getting-started),
[Antigravity App](https://antigravity.google/download), or
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). For DSH,
`npm install -g @deepseek-ai/dsh` installs the CLI; this integration requires
DSH 0.2.2-rc.5 or newer and the Node version required by the installed package.
DSH 0.2.2-rc.5 requires Node 24.9 or newer. If a Host service uses an older
Node version, install DSH with a separate compatible Node and use a launcher
that invokes DSH's `lib/bin.js` with that Node and forwards all arguments.
Verify `dsh --version` and ACP startup under the service account; do not replace
the Host's Node runtime solely to run DSH.
The [official DSH Desktop download](https://www.deepseek.com/en/download/) is
separate and uses its own provider configuration.
Verify the selected executable with `--version` and make it available on PATH.
For Channel with Claude Code, install the ACP project's adapter with
`npm install -g @agentclientprotocol/claude-agent-acp` and retain its bundled
Claude SDK and CLI dependencies. CordisX checks adapter 0.113.0 or newer and its
managed-policy resolution before starting a Claude Channel session.

For Claude Code an invocation-scoped `--settings` overlay pins the endpoint and
credential helper, so a user settings `env` entry cannot redirect the explicitly
selected service. The key stays in the child environment, never command arguments
or a settings file. Existing tool permissions are retained; the launcher does
not enable bypass mode. A loopback managed gateway can also serve Claude Code.
When it needs bearer authentication, the existing owner issues a command-backed
credential lease for that CLI session; the upstream credential is not put in
arguments or the settings overlay. The gateway must support Anthropic Messages
for the selected model. Managed gateway catalogs do not yet declare that
protocol, so an incompatible gateway can return an error after launch.

## Select an existing plugin service

Keep the CordisX Host for the selected profile running, with the provider plugin
enabled and logged in. List the exact provider and model IDs:

```sh
cordisx cli --list
cordisx cli --list --profile work
cordisx cli --list --profile work --owner-app codex
```

Use an exact provider ID and model ID from that output:

```sh
cordisx cli --service PROVIDER_ID --model MODEL_ID
cordisx cli --profile work --service PROVIDER_ID --model MODEL_ID -- --no-alt-screen
cordisx cli --service PROVIDER_ID --model MODEL_ID -- exec 'Explain this project'
```

Plugin-managed services such as Aiden/TraeX and Manager-managed connections use
the live Host's existing gateway and credentials. The CLI does not export plugin
login or copy credentials into Codex configuration. It holds a launch-scoped
command-backed credential lease and releases it when the child exits or startup
fails. Owner/service replacement invalidates the lease; start a new CLI session.
The wrapper asks its terminal child to exit and, if it does not respond, ends it
after a short grace period. It does not replay the interrupted request. An
orphaned launch expires. The existing App and unrelated services are retained.

In the standalone service candidate, a plugin change is rejected while an
active terminal uses that plugin or a dependent. Finish the affected session
and retry. Unrelated active terminals retain their leases; new terminal launches
may be temporarily unavailable during a plugin change. This guard does not yet
cover native adapters or external model API clients.

The CLI discovers the single live owner among configured App namespaces that
contain the selected profile; `--owner-app ID` requires that exact namespace.
Multiple claiming owners, an insecure or unverifiable endpoint, and an owner
change are errors: the CLI never picks one by order. A standalone service owner
can supply dynamic plugin services as well. This does not make Desktop and
service mode concurrent owners: one profile still has one runtime owner. Codex
CLI's host-isolated data root is resolved only from its own Codex profile.
Shared model-service declarations do not use an owner lease, so `--owner-app`
applies to listing or selecting a live plugin/Manager service, not to those
independent declarations.

`--list` merges the live catalog with compatible shared declarations; `managed: true` marks
plugin/Manager gateways, and shared declarations carry `source: "model-service"`.
Without a live Host the result is `complete: false` and lists shared services only.
Other native configured providers use the path below.
The model list reflects current eligibility and provider login state; an absent
or removed model cannot be selected by inventing an ID.

This iteration selects the provider at launch. It adds neither a provider switch
command nor cross-provider entries to Codex's `/model` menu. Changing providers
means exiting this terminal session and starting another with the desired
service. Codex's own model menu still follows that binary's behavior; do not
assume that a menu model is supported by every gateway.

## Native Codex providers

Without `--service` or `--list`, the wrapper starts Codex with its existing
provider configuration and needs no running CordisX Host:

```sh
cordisx cli -- --profile my-provider
cordisx cli -- -c 'model_provider="my-provider"' --model MODEL_ID
cordisx cli -- exec --help
```

Configure custom endpoints and authentication through the
[Codex configuration reference](https://developers.openai.com/codex/config-reference).
Codex requires its supported Responses protocol; an arbitrary Chat Completions
or Anthropic endpoint is not automatically compatible. A CordisX provider plugin
may implement the required gateway adaptation.

Arguments before `--` belong to CordisX. Its `--profile` selects the existing
CordisX profile; a Codex `--profile` goes after `--`. Host-isolated profiles use
their own existing Codex home. Unknown profiles are rejected rather than created.
With `--service`, pass-through arguments cannot replace the selected
provider/model, model catalog, or remote app-server connection.

## Per-run instruction override

```sh
cordisx cli --instructions-file ./prompt.md
cordisx cli --service PROVIDER_ID --model MODEL_ID --instructions-file ./prompt.md
```

Claude Code uses its native `--system-prompt-file` (requires a compatible client).
The file must be nonempty, regular, and at most 1 MB. The wrapper passes the
resolved path as Codex's `model_instructions_file` for this invocation. It does
not change the global default or remove independent tool/permission policies.
Whether an already-loaded or resumed thread adopts a different override depends
on the selected Codex version; this command is not a promise to rewrite past
history or instantly replace a running thread's instructions.

## Availability and verification

- Before launching a terminal, CordisX runs a captured `--version` check of the
  selected client with a five-second timeout. A missing CLI, broken launcher,
  permission failure or failed check reports installation/PATH guidance before
  preparing a model-service credential lease. Client output is not forwarded by
  this check. `--help` and `--list` do not require an installed client.
  If the executable disappears or execution is denied after the check,
  CordisX catches the launch error, gives repair guidance and releases any
  prepared provider lease.
- Missing Codex CLI: install it with `npm install -g @openai/codex@latest`, then
  run `codex --version` in the same terminal. See the
  [official installation guide](https://learn.chatgpt.com/docs/codex/cli) for
  standalone and Homebrew alternatives.
- A pnpm launcher may survive removal of the global package directory it points
  to. Repair that installation with `pnpm add -g @openai/codex@latest --force`
  and verify `codex --version`. If an old entry still takes precedence, correct
  PATH or open a new terminal. CordisX does not silently select another install.
  To select a known working entry, add `--executable /absolute/path/to/codex`
  (or `--codex-executable`) before the `--` argument boundary.
- Missing or older live Host: `--service`/`--list` report unavailable. They never
  start another App, fabricate an inactive runtime, or fall back to stale login.
- A gateway that does not implement Codex's required wire contract may fail even
  when its model appears in a catalog. Check the actual provider response.
- Exit status follows the Codex child. Startup errors and provider retirement
  return nonzero status.

Source tests cover the production management socket, exact model selection,
credential-helper execution/revocation, process startup failure, owner lifetime,
and pass-through arguments. A local real-Codex Responses fixture covers request
routing and instruction-file delivery. These do not establish external provider
account acceptance or a native desktop UI test.
