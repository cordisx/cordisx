# CordisX distribution and CLI architecture

## Goal

CordisX must be usable without cloning a repository or hand-authoring a project
configuration. `npx cordisx` is the zero-install launcher and automation entry;
a signed native launcher is the long-term default for users who should not need
Node.js. Both entrypoints resolve the same versioned home configuration,
application adapters, named profiles, plugin state, and permission grants.

This document owns the settled product-distribution contract. Runtime internals
remain in `architecture.md`; normative plugin schemas remain in
`cordisx-protocol`; catalog entries remain in the marketplace repository.

See [CLI model-service export](model-service-cli-export.md) for `cordisx model export`,
portable selection, output privacy and target Manager import.

## Progressive readiness

Host beta.40 separates workspace readiness from admitted provider preparation.
The core and legacy service dependency closure must adopt before workspace
readiness is published. Background startup services continue in their owning
lifecycle. A `start` command additionally waits for its command-mode always
requirements and an explicitly requested provider/model, including their
dependency closure. A timeout or cancellation ends that caller's wait without
stopping the shared preparation or replacing the requested target.

The selector and Model Services page retain pending, authentication-required,
catalog-pending, failed, and ready states. A usable window does not imply that
every provider is executable. Login remains an explicit owning-service action.
See [progressive startup](progressive-startup.md) for state, page-action,
configuration, cleanup, and native adapter boundaries.

## Command model

The stable grammar is:

```text
cordisx [app] [profile] [--data shared|host-isolated] [options] [-- host-arguments...]
cordisx run [app] [profile] [options] [-- host-arguments...]
cordisx start|status|logs|stop|restart [app] [profile] [options]
cordisx setup
cordisx app
cordisx app check
cordisx app update
cordisx config
cordisx doctor
cordisx dev [plugin-path]
cordisx plugin list|operation|search|info|install|update|enable|disable|uninstall|hide|unhide [arguments] [options]
cordisx source list|add|edit|enable|disable|remove|refresh [arguments] [options]
```

Use [service mode](standalone-services.md) to run plugin backends and the model API without a desktop App or local Agent.

Examples:

```bash
npx cordisx
npx cordisx codex
npx cordisx codex work
npx cordisx codex work --data host-isolated
npx cordisx claude-code personal
npx cordisx setup
npm install --global cordisx@beta
cordisx app
```

On macOS, `cordisx app` installs or reuses the single lightweight
`~/Applications/CordisX.app` launcher and opens it. The launcher has its own
Dock identity and no windows. Opening or reopening it launches or activates the
currently configured default Host profile. Its Dock and application menus read
the current default app's real profiles from the home configuration when the
menu opens, so changing the default does not require reinstalling the bundle.
Selecting a profile launches or activates that exact CordisX-owned instance.

The launcher stores its runtime descriptor and any private Host projection
cache under `~/Library/Application Support/CordisX/app-launcher`; it does not
install visible per-profile applications. Quitting CordisX exits only this
launcher and never stops a Host. It never changes Dock pins or addresses a
process by application name. The command requires CordisX and Node to resolve
from stable installed paths because the application must remain usable after
the invoking shell exits. `app` is reserved as this command; use
`cordisx start app` if a Host adapter is actually named `app`.

A global CLI installation or upgrade refreshes an existing, owned CordisX App
through its package lifecycle hook. It preserves the App bundle path and the
recorded CordisX and Codex data roots, and does not open the App or start a
Host. A first installation never creates an App implicitly. If lifecycle
scripts are skipped or the refresh fails, `cordisx app update` performs the same
update explicitly without opening the App. The current running launcher continues
until it is quit; reopen it to load an updated native helper. This does not
automatically restart or replace a running Host profile.

`cordisx app check` reports `missing`, `current`, or `update-available` in JSON.
It reads the owned App and compares its recorded runtime and native helper to
the installed CLI without creating config, installing files, or opening any
application. `cordisx app update` refreshes only an existing owned App in place,
preserves its recorded CordisX and Codex data roots, and leaves the App and Host
closed. If the App is missing, use `cordisx app` to create it first.

On macOS, starting or restarting a Codex profile refreshes the runtime of its existing private Shared or Isolated shortcut. Its icon can update later when profile artwork becomes available. To update only the launch target, run `cordisx app refresh-shortcut [app] [profile]`. The command selects the profile's configured data mode, verifies the bundle identity, and updates its private registration. The running App and service keep their current processes. Add `--previous` to restore the recorded previous runtime while its descriptor still matches and the original installation remains available. A missing shortcut or changed rollback target produces an error.

If a versioned installation moved and its previous runtime was omitted during refresh, first identify the former private descriptor from a trusted record of the selected shortcut. From a built Host checkout, run the maintenance command below with the observed descriptor IDs, the SHA-256 of the former descriptor file, a published release archive, and its independently verified SHA-512 integrity.

```sh
node scripts/recover-shortcut-runtime-history.mjs \
  --home "$cordisx_home" --app codex --profile "$profile" --mode shared \
  --current "$current_id" --previous "$former_id" --digest "$former_sha256" \
  --archive "$release_tgz" --integrity "$registry_integrity"
```

Review the dry-run result before adding `--apply`. The procedure records the canonical descriptor and rollback metadata while keeping the active launch target in place. The ordinary `cordisx app refresh-shortcut codex "$profile" --previous` command can then restore the verified installation. If the original selection cannot be independently established, leave the rollback history untouched.

The bare command is an idempotent background `start`; `cordisx run` retains
the foreground launcher lifecycle for terminals and development diagnostics.
One authority exists per app/profile at `~/.cordisx/run/<app>/<profile>/`.
`start` waits for CDP renderer readiness, reuses a ready matching instance, and
rejects a version or effective-configuration mismatch until an explicit
`restart`. `status --json` emits stable app, profile, status, PID, uptime,
version, and CDP endpoint fields. `logs` reads that instance's private log and
`logs --follow` streams appended lines. `stop` and `restart` address only the
authenticated supervisor and its launcher-owned process group; they never use
an unscoped application-name kill.

`start`, `stop`, and `restart` serialize through an app/profile-scoped kernel
lock that is released automatically when the owning CLI exits. A detached
supervisor does not begin Host initialization until its matching state record
is published. Upgrades from the earlier existence-only `start.lock` require an
explicit `--recover-startup` operation after all older CordisX commands for the
selected app/profile have exited; an empty or old lock file is not treated as
proof that recovery is safe. A detached supervisor that fails before readiness
publishes its own failure reason, which `start` reports and `status` retains.
The independent Chromium profile is reserved separately by a launcher-owned
launch lock with its own automatic reclaim rule, described in the
[launcher runtime reference](launcher-runtime.md#host-profiles-cleanup-and-skill-deployment);
`--recover-startup` never touches that lock.

`app` is an adapter id, not a hard-coded union owned by the CLI. `codex` is the
first implementation. `claude-code` and later hosts use the same grammar only
after their adapters are installed and report launch support; an unknown or
unavailable adapter fails with a typed diagnostic and must never silently fall
back to Codex.

`profile` is a reusable CordisX launch profile within an app. If the named
profile exists, the CLI reuses it. If it does not exist, the CLI creates and
persists a shared-Host profile before launch. Profile ids use the portable
grammar `[a-z0-9][a-z0-9._-]{0,63}`; a separate display name may be localized
or contain arbitrary user-facing text.

Arguments after `--` belong to the selected host. CordisX options and host
arguments never share an ambiguous positional parser.

Plugin and discovery-source management use the selected Host profile, defaulting
to the configured profile when `--profile <profile>` is omitted. Queries support
`--json`. Mutations support `--dry-run` to inspect the shared management plan
without changing persistent state and `--yes` to confirm the management change
without an interactive prompt. `--yes` never grants plugin permissions. An
install or update that needs new permissions remains in the Host-owned permission
review flow. JSON mode emits one JSON value for success or failure. Management
errors exit nonzero; exit status 2 identifies a required permission review.

For a running service, `plugin enable` and `plugin disable` also accept
`--async`. The service returns an operation ID; use `cordisx plugin operation
<operation-id> --json` to read its outcome and the current plugin state. An
Agent may supply `--operation-id plugin-operation-<UUID>` to keep a known ID if
the submission response is lost. Repeating the same ID and operation reads the
existing record. `permission-review-required` does not grant the requested
permissions. After an interruption or unknown result, check the current state
before choosing whether to retry; the service does not replay the old switch.

Management remains useful while the Host App is stopped. Successful offline
mutations persist the desired profile state through the same management service
used by the Manager UI; the result reports pending runtime activation honestly
until a compatible Host runtime applies it. Hiding a catalog entry only changes
discovery visibility. It does not disable or uninstall an installed plugin.

Discovery sources are stored by canonical URL and may be selected by either
that URL or an exact, unique Host-owned local name. `source edit` replaces URL,
name, description, and trust state atomically, and canonical source URLs remain
unique. User-added canonical HTTPS sources without a query are trusted by
default; `--untrusted` opts out. HTTP loopback and query-bearing HTTPS sources
remain available for discovery but do not become trust roots, and explicitly
marking either form trusted is rejected.

## Shared MCP servers

Edit the private home configuration shown by `cordisx config` and add an
`mcp` object. The same declarations apply to Codex and the `claude-code`
terminal client; `apps` replaces a whole named entry for one client, and `null`
excludes it. Existing native servers remain independently configured.

```json
{
  "mcp": {
    "servers": {
      "local-tools": {
        "type": "stdio",
        "command": "node",
        "args": ["/path/to/server.js"],
        "cwd": "/path/to/project",
        "env": { "TOKEN": { "env": "MY_MCP_TOKEN" } }
      },
      "remote-tools": {
        "type": "http",
        "url": "https://example.com/mcp",
        "headers": { "Authorization": { "env": "MY_MCP_AUTHORIZATION" } }
      }
    },
    "apps": { "claude-code": { "local-tools": null } }
  }
}
```

Merge this object into the existing configuration; it is not a complete
configuration file. `cordisx config` prints the path and a redacted summary.
String values are literal; `{ "env": "NAME" }` reads a nonempty variable
from the actual launch environment for `env`, `url`, or `headers`. A missing
reference stops startup with its variable name, without printing its value.
Use environment references for secrets. An environment-referenced URL must be
resolved for Codex, so its value is saved in its private `config.toml`. Claude Code HTTP URL and
header references are resolved in its private, temporary adapter file.

Only stdio and streamable HTTP are supported; SSE, WebSocket, OAuth settings,
and additional native-specific fields are not projected. For a stdio server,
`cwd` and renamed environment references use a Node subprocess wrapper. CordisX
synchronizes an integrity-marked block in the effective Codex home before native
initialization, preserving other tables; a native server with the same name or
an edited managed block stops the launch for manual resolution. Removing a
server removes only its intact managed entry at the next launch. Claude Code
receives a private per-session `--mcp-config` file alongside its normal settings;
it is removed when the session ends. Its server names use the `cordisx_` prefix
so ordinary same-name native servers remain available. A collision with a user
or project server using that exact prefixed name stops the launch. Managed and
plugin-provided servers remain subject to Claude Code's native precedence. This
adapter is for Claude Code, not Claude Desktop. When CordisX MCP servers are enabled, native `--mcp-config`,
`--strict-mcp-config`, and Codex `-c mcp_servers...` overrides are rejected
to avoid silently replacing the managed adapter. Help, listing, dry-run and
attach operations do not synchronize MCP configuration.

## Home configuration

The canonical configuration is `${homedir}/.cordisx/config.json`. It is user
configuration, not project source. Project-local files may override developer
composition during `cordisx dev`, but ordinary launch must not create a
`cordisx.config.json` in the current directory.

The initial schema is conceptually:

```json
{
  "version": 1,
  "defaultApp": "codex",
  "plugins": [],
  "apps": {
    "codex": {
      "defaultProfile": "default",
      "profiles": {
        "default": {
          "displayName": "Default",
          "dataMode": "shared"
        },
        "work": {
          "displayName": "Work",
          "dataMode": "host-isolated"
        }
      }
    }
  }
}
```

`apps.<app>.profiles.<profile>.defaultModelProvider` optionally selects the
Provider used by a new native conversation draft for that App/profile launch.
The value is a Provider ID such as `openai`, an enabled managed plugin Provider,
or a Provider already present in Codex `model_providers`. Unknown, disabled, or
currently unavailable Providers fall back to the native Codex default and are
not activated automatically.

`apps.codex.profiles.<profile>.configModelCatalogs` explicitly maps configured
provider IDs to local model catalogs for that named profile. See
[config provider catalogs](native-model-providers.md#explicit-config-provider-catalogs)
for format, path resolution, migration and restart behavior. This does not change
native endpoint or authentication configuration.

`apps.codex.profiles.<profile>.selectorIcons` optionally maps non-native
provider IDs and provider-local exact model IDs to bounded built-in brand keys
or `generic`. It is presentation-only; see
[selector icons](native-model-providers.md#selector-icons). The reserved native
`openai` provider cannot be overridden.

Profile fragment:

```json
{
  "apps": {
    "codex": {
      "profiles": {
        "default": {
          "displayName": "Default",
          "dataMode": "shared",
          "defaultModelProvider": "openai"
        }
      }
    }
  }
}
```

The first generated configuration always uses `plugins: []`. CordisX itself is
host infrastructure, not a bundled demo plugin, and setup must not silently
activate `slot-showcase` or any other example. Version 1 loads explicitly
configured trusted local plugin entries. Package management uses the separate
Host-owned lifecycle authority.

From beta.70, a configured `plugins[].entry` may also point to a local `.tgz`
or `.tar.gz` package. The launcher hashes the actual archive, validates its
package/runtime manifests, and loads an immutable staged graph. The verified
archive digest, version and canonical source reach the PermissionBroker so an
exact Marketplace certification can apply to Manager rendering. An unpacked
JS entry does not acquire archive certification from its manifest. Configured
packages remain separate from Marketplace activation records and reserve their
plugin ids; the archive path does not create a lifecycle install or grant other
permissions.

### Install a local archive in one profile

On macOS and Linux, select an existing, stopped profile and supply the exact plugin version, canonical HTTPS source and SHA-256 of the compressed file. Run the preflight with:

```sh
cordisx plugin install example --profile work --archive /absolute/path/example.tgz \
  --version 1.0.0 --canonical-source https://github.com/example/plugin \
  --integrity "sha256:<64 lowercase hexadecimal digits>" --dry-run --json
```

Replace `--dry-run` with `--yes` to apply. The CLI verifies the file again and holds the selected profile's owner lock through commit. An applied result with `pendingActivation: true` registers the package for the next start. Read it back with `cordisx plugin list --profile work --json`. An identical repeat preserves the activation revision and enabled state. For a newer version from the same canonical source, choose `plugin update` and provide its exact archive details.

This entry uses the configured-archive validators for runtime manifests v12–v16 and the profile's normal installation and permission review. A required permission decision returns `permission-review-required` and leaves the package uninstalled or the previous version in place. Optional on-use permissions retain their existing policies. The source argument is compared with the package manifest. Marketplace membership and certification come from their separate Host authorities. The CLI leaves active owners and other profiles alone.

The persisted document is versioned and strictly validated. Writes use a
same-directory temporary file, fsync where available, atomic rename, and user-
only permissions. Setup may tighten the canonical existing `~/.cordisx`
directory left by an older CordisX launcher; an explicit `CORDISX_HOME` with
broad permissions fails closed instead of being modified. A migration
preserves unknown future fields only when their owning schema allows them; a
failed migration leaves the last readable file in place and reports a recovery
path.

`cordisx setup` and implicit first launch call the same idempotent
`ensureHomeConfig()` operation:

1. return the validated configuration when it already exists;
2. migrate an older supported version atomically;
3. use deterministic `codex/default/shared` defaults in version 1 without
   waiting for interactive input; a later setup UI may offer other installed
   launch-capable adapters without changing this file contract;
4. fail with the exact missing adapter or choice rather than falling back to a
   different host;
5. create the parent directory and initial configuration without overwriting an
   unrelated or invalid file.

Resolution precedence is CLI option, named profile, app default, global
default, then adapter default. Every resolved launch plan is inspectable through
`cordisx doctor` without starting the host.

## Configured Git Skills

Add portable Git references to the top-level `skills` array in the CordisX home
`config.json` (see `cordisx config` for its location). For example:

```json
{
  "skills": [
    "https://example.com/team/skills.git#main@review",
    "https://example.com/team/other.git@skills/check"
  ]
}
```

These are excerpts to add to an existing version-1 configuration, not a complete
config file. Each source is a Git URL, optionally followed by `#ref` and
`@skill`. The selector matches a directory name or repository-relative path;
without one, every discovered directory containing `SKILL.md` is installed.
Ambiguous names require a path. SSH Git URLs are supported; authenticate through
Git's normal credential or SSH mechanisms rather than embedding credentials in
URLs. Non-Git registries and DYAI object declarations are not supported.

A named Codex Desktop launch installs configured Skills into its effective
`HOME/.agents/skills` before the Host starts, including isolated profiles.
`cordisx start --mode cli codex` uses the user's `.agents/skills`; Claude Code
uses `~/.claude/skills` (or `$CLAUDE_CONFIG_DIR/skills`). Claude Desktop is a
separate application. Help, list, dry-run and attach do not install Skills.

Run `cordisx skills install` for all configured sources or
`cordisx skills install 'https://example.com/team/skills.git#main@review'`
for a one-off source. Add `--client codex` or `--client claude-code` to target
one client; the default is both. `cordisx skills update` fetches configured
sources again, and accepts the same optional source and client options. One-off
installs do not modify the configuration.

The first install clones the source and caches a checked-out copy under the
CordisX home. Starts and `install` reuse that snapshot, so they work offline;
`update` refreshes it. If refresh fails, the previous snapshot remains usable,
a warning is emitted and the explicit command exits unsuccessfully. Sources
without a cache report an error and do not prevent the client from launching.
The installed files are real copies, avoiding reliance on cross-client symlink
discovery; source Skills containing symlinks are rejected. CordisX records an
ownership marker and content digest, refuses to replace unmarked, differently
owned or locally modified directories, and reports conflicts. Removing a source
from configuration does not delete installed files. Only use repositories whose
instructions and scripts you trust.

## Bundled Skills

<a id="bundled-plugin-development-skill"></a>

This source revision packages one `cordisx` entry and three supporting Skills
under `dist/skills`: `cordisx-docs` for standard documentation, `cordisx-qa` for
user experience recorded as questions and answers, and
`cordisx-plugin-development` for developing plugins. Users can describe their
goal without choosing a supporting Skill. Each Skill remains independently
discoverable; the launcher does not change an assistant's Skill picker.

Every non-dry-run named launch deploys the bundled copies before the Host starts. Shared profiles target
the `HOME` declared by the resolved launch plan; `host-isolated` profiles
target their private Host `HOME`. Direct-entry and config-driven Vite
development use the same deployment path. Attach mode skips deployment because
the launcher cannot prove the existing Host process's effective `HOME`.

Each Skill's `version.json` records its guidance revision and owning source.
The Docs Skill is maintained in `cordisx/docs`; its complete snapshot under
`skills/cordisx-docs` records the exact upstream commit and file digests in
`upstream.json`. Update that snapshot from its owning source, not by editing a
second independent copy. Startup and packaging do not fetch mutable remote
Skill instructions. Published releases can predate this bundle; the published
`0.1.0-beta.13` provisions only Plugin Dev.

Packaging mirrors each Skill with all references; installation
validates it and records the provenance in the management marker. Existing v1
markers without provenance remain valid. Provenance is diagnostic: the complete
content digest determines replacement, not a semver comparison. Launching an
older CLI can therefore restore its older bundled guidance. An unmarked old
copy cannot be distinguished from user edits and is not silently overwritten.

Each target marker records a digest over the relative path and bytes of every
Skill file. Deployments take an adjacent directory-level lock before inspecting
or changing the target, so concurrent CordisX starts serialize against the same
Host `HOME`. If the actual target still matches its marker, an equal bundled
digest is unchanged and a different bundled digest is installed through a staged,
verified atomic replacement. The target is checked again after it is moved to
the private rollback path. Rollback restores that copy only while the target is
still absent; it never removes a directory or edit that appeared concurrently,
and reports the preserved rollback path when automatic restoration is unsafe.
An abandoned or unidentifiable deployment lock fails after a bounded wait and
is left in place for explicit recovery; CordisX never guesses that another
process's lock is stale and removes it.
An unmarked directory whose complete contents exactly equal the bundled Skill
is adopted by writing only the marker. If verification then fails, CordisX
removes that marker only after atomically isolating it and proving both its
original filesystem identity and exact bytes. A marker replaced or edited
concurrently is restored or retained at a reported recovery path. Any other
unmarked, invalid, or locally edited target remains untouched and emits a
non-blocking diagnostic. Other bundled Skills may still deploy; a conflict is
reported for its exact directory, not as successful installation of all Skills.
Structural package or filesystem deployment errors
remain launch failures. Dry runs never create or update a Skill directory.

Attach mode remains available for graph-free production composition and
plugins whose renderer code is one injected module. An enabled production
browser-ESM graph instead requires a launcher-owned native Host: the launcher
must establish the strict-CSP policy before reloading and installing that
graph. The CLI therefore rejects a production graph combined with `--attach`
before it connects to the existing process.

## Independent CordisX launches and explicit Host-root isolation

`dataMode` has two values with deliberately different scopes:

- `shared` is the default independent CordisX launch. It starts a separate
  Host process with a persistent, profile-scoped Chromium `--user-data-dir`
  under `CORDISX_HOME`, while explicitly sharing `HOME` and `CODEX_HOME` for
  the existing account, conversations, projects, and model configuration.
  It never reads, copies, or changes browser cookies.
- `host-isolated` is an advanced explicit opt-in with separate Host data roots
  as well as a separate Chromium profile. It may require a separate sign-in;
  it is not what “independent CordisX configuration” means.

The adapter translates this intent into host-specific environment variables,
directories, and launch arguments. The CLI must not know that one host uses
`CODEX_HOME` while another uses different roots. An adapter must enumerate the
roots it shares or isolates in the doctor output and tests; a mode is
unavailable until that adapter can enforce it completely.

CordisX never modifies an installed host application. A shared launch has its
own persistent Chromium profile, so it can run beside the normal Host without
Electron singleton hand-off or a cold restart. `--system` is the explicit
escape hatch to the normal Host Chromium profile; `--profile-dir` changes only
the independent Chromium directory and does not alter `HOME` or `CODEX_HOME`.
Host-root isolation is a filesystem/profile contract, not a security identity
boundary:
platform keychains, device identity, and other operating-system services may
still be shared unless a future adapter can project them explicitly.

### Development-only CDP injection timeout

Normal renderer injection uses a 60-second timeout. Development and real
showcase capture bundles can be substantially larger than release bundles and
may opt into a longer process-local timeout with
`CORDISX_CDP_INJECTION_TIMEOUT_MS`. The value is milliseconds and must be an
integer from 5,000 through 600,000. Invalid values fail before injection rather
than silently changing launcher behavior.

Do not persist this override in the CordisX Home configuration and do not raise
the product default to accommodate a capture. The homepage capture workflow
uses `300000`; see
[`showcase-capture-integration.md`](showcase-capture-integration.md) for the
ownership and verification boundary.

Version-1 configurations containing `"dataMode": "isolated"` remain accepted
as a non-destructive alias for `host-isolated`. CordisX does not rewrite that
file merely by reading it; later profile writes use the explicit spelling.

## Product monorepo

The `cordisx/cordisx` repository becomes an npm-workspaces monorepo. The root is
always private and owns orchestration only:

```text
packages/
  cli/                     # public package: cordisx; bin: cordisx
  create-cordisx-plugin/   # public package and bin of the same name
  runtime/                 # private host-neutral runtime composition
  adapter-codex/           # first host adapter
  sdk/                     # future public package: @cordisx/sdk
examples/
  plugins/
tests/
```

The first migration keeps runtime and Codex-adapter source inside
`packages/cli` while package boundaries are extracted in later reviewable PRs.
The already published `cordisx@0.0.0` and
`create-cordisx-plugin@0.0.0` packages are an explicit, one-time name-
reservation exception requested by the project owner. They must remain clearly
labelled non-functional reservations until replaced by the functional releases
defined below; no additional empty public packages may be invented.

Repository ownership does not change:

- `cordisx-protocol` continues to own normative schemas and conformance; its
  public npm package is `@cordisx/protocol` and is published from that repo;
- `marketplace` continues to own catalog data and feed generation;
- `cordisx` owns the launcher, product runtime, adapters, SDK implementation,
  scaffolder, and release automation.

The canonical unscoped `cordisx` package owns the friendly CLI. There is no
duplicate `@cordisx/cli` package. `create-cordisx-plugin` owns the
`create-cordisx-plugin` bin used by both `npm create cordisx-plugin` and
`npx create-cordisx-plugin`; its generated project depends only on public
CordisX/Cordis surfaces and never imports monorepo-private paths.

## Package and release contract

A registry name may be reserved by the explicit `0.0.0` exception above, but it
is considered product-ready only after a functional package is published and
the registry reports the intended maintainers. A local `name` field or registry
404 is not evidence of either state. Misleading placeholders and unusable
release tarballs remain forbidden.

Every public package requires:

- an explicit repository license and matching `license` metadata;
- repository, homepage, bugs, engines, exports, and bin metadata;
- an allowlisted `files` set containing built output and required assets only;
- a reproducible `prepack` build and clean-tree package-content test;
- a temporary-directory install test that executes every public bin;
- provenance and a GitHub Actions trusted-publisher workflow after the initial
  ownership bootstrap;
- protected release environments and no long-lived publish token when trusted
  publishing is available.

The first `cordisx` release must make `npx cordisx --help`, `npx cordisx setup`,
and a no-launch doctor/config probe work. The first
`create-cordisx-plugin` release must generate a package that installs,
typechecks, tests, and exposes a valid CordisX plugin entry. Name reservation is
a result of those usable releases, not a separate empty publication.

## First npm beta delivery

The first installable release train is `0.1.0-beta.0` for both `cordisx` and
`create-cordisx-plugin`. The two packages advance together while the generated
template directly depends on the CordisX CLI/contracts package. Every retry or
follow-up release uses a new immutable prerelease version; a published version
is never overwritten or reused.

Both packages publish with the explicit `beta` dist-tag. The existing
name-reservation packages remain `latest: 0.0.0` until a separate stable-
promotion decision. Publishing without `--tag beta`, moving `latest`, or
promoting a beta as an incidental recovery action is forbidden. Because npm
resolves unqualified commands through `latest`, beta users must include the
channel explicitly:

```bash
npm install --global cordisx@beta
npx cordisx@beta --help
npm create cordisx-plugin@beta my-plugin
npx create-cordisx-plugin@beta my-plugin
```

The generated bin and project remain compatible with the unqualified
`npm create cordisx-plugin <directory>` and
`npx create-cordisx-plugin <directory>` forms once the functional package is
locally selected or deliberately promoted to `latest`; the beta documentation
must not imply that the placeholder `latest` package is functional.

The beta package boundaries are:

| Package                 | Owns                                                                                                                                                                      | Must not imply                                                                            |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `cordisx`               | Launcher CLI, home configuration, trusted-local plugin loading, public contracts, direct Vite development modules, and generation replacement                             | Marketplace installation, signing, an execution sandbox, or enforced capability isolation |
| `create-cordisx-plugin` | Standalone, multi-plugin workspace, and embedded project creation; versioned plugin templates; project scripts; workspace integration; and generated-project verification | Registry/catalog submission, signing, permission grants, or marketplace activation        |

The scaffolder package exclusively owns
`packages/create-cordisx-plugin/template`. It is copied from the published
tarball rather than downloaded from a branch or from `roadmap`. The template
exports its version-1 manifest from the runtime entry, requests no platform
capabilities by default, uses structured host-owned surfaces, and is testable
with `cordisx dev <entry> --dry-run`. Template changes and their generated-
project tests land in the same PR; no second copy is maintained in CordisXMono
or the docs repository.

### Creator project shapes

The compatible positional form remains the default standalone plugin:

```bash
npx create-cordisx-plugin@beta my-plugin
```

Two explicit non-interactive modes cover the other supported product shapes:

```bash
# A repository dedicated to several independently addressable plugin packages.
npx create-cordisx-plugin@beta --mode workspace my-suite \
  --plugin chatroom --plugin calendar

# One or more plugins embedded in an existing business project.
npx create-cordisx-plugin@beta --mode embedded ./business-project \
  --plugin chatroom --plugin calendar
```

The dedicated workspace owns `cordisx.config.json`, a root package and
TypeScript project, and `plugins/<id>` packages. All configured entries share
one CordisX development command and Vite server while retaining separate
plugin ids, source entries, build output, and Cordis generations.

Production build output is deliberately per plugin. A normal Vite Rollup-input
build writes `module.js`, content-addressed `chunks/` and `assets/`, and
a formal `artifact.json`; CSS splitting and external static assets remain
enabled. Dedicated workspaces and embedded projects invoke each plugin's Vite
config separately, so an immutable generation never depends on a chunk owned
by another plugin id. Development config entries continue to point at source
and retain the single shared Vite/HMR server described below.

Generated Vite configs call the public `cordisx/vite`
`cordisXPluginViteConfig()` helper. That shared author/Host pipeline owns output
shape, artifact indexing, and the closed Host-singleton virtual modules; plugin
projects do not duplicate its Rollup rules.

Embedded mode owns the following boundary without restructuring the business
project:

```text
business-project/
└── .cordisx/
    ├── package.json
    ├── scripts/build-plugins.mjs
    ├── tsconfig.json
    ├── config.json
    ├── .gitignore
    └── plugins/
        ├── chatroom/src/
        │   ├── index.tsx
        │   └── overview-page.tsx
        └── calendar/src/
            ├── index.tsx
            └── overview-page.tsx
```

Every embedded config entry is relative to `.cordisx/config.json`. Repeating
the creator with a new `--plugin` appends that plugin and does not replace
existing business files, CordisX package fields, TypeScript settings, or plugin
directories. A collision fails before mutation.

Each embedded plugin also owns a `vite.config.ts`. Its graph is emitted under
`.cordisx/dist/runtime/<plugin-id>/`; declarations stay in `.cordisx/dist/types/`, and the build driver reads the project config and
builds every id separately.

`--integration auto` joins an existing supported workspace and otherwise
keeps `.cordisx` isolated. pnpm integration adds `.cordisx` to the existing
`pnpm-workspace.yaml`; npm, Yarn, and Bun integration adds it to the existing
`package.json#workspaces` declaration. Workspace integration retains an
independent `.cordisx/package.json` and `.cordisx/tsconfig.json`; the selected
package manager controls physical dependency storage or PnP. Explicit
`--integration isolated` keeps the install and `node_modules` within
`.cordisx`, while `--integration workspace` fails unless a supported workspace
already exists. `--package-manager npm|pnpm|yarn|bun` is available for
deterministic, non-interactive creation.

### Project development composition

`cordisx dev` without a positional entry discovers a project composition by
walking from the current directory towards the filesystem root. At each
directory it checks `.cordisx/config.json` first, then the compatible
`cordisx.config.json` root file. The nearest directory wins. `--config <path>`
selects one file explicitly and skips discovery; `cordisx dev <entry>` keeps
the single-entry workflow.

The embedded layout separates two path boundaries:

```text
business-project/                 project root / Vite workspace
└── .cordisx/                     configuration root
    ├── package.json
    ├── tsconfig.json
    ├── config.json
    └── plugins/
        ├── chatroom/src/
        │   ├── index.tsx
        │   └── overview-page.tsx
        └── calendar/src/
            ├── index.tsx
            └── overview-page.tsx
```

`plugins[].entry`, provider data directories, and a relative Codex executable
resolve from the configuration root. Vite workspace discovery, project-scoped
Chromium identity, runtime workspace metadata, and other business-project
semantics use the project root. One configuration may list multiple plugin
entries; one development command serves them through the same Vite server and
native Host process. The legacy root file has one shared project/config root.

### Explicit local development entry

`cordisx dev <entry>` is the local plugin development path. The positional
entry is resolved to one absolute path and reported as `origin: local-dev`;
this is not an installed package source, marketplace source, canonical share
URL, or durable lifecycle record. Phase 1 derives the launcher plugin id from
the entry basename. The module's runtime manifest must declare that same id;
an id mismatch is an activation failure and retains the previous generation.
For both positional-entry and `--config` development launches, the project or
configuration root resolves source and other project-relative inputs only.
Host persistence remains in the selected `CORDISX_HOME`: PublisherGrant state
is under `state/publisher-grants`, and the default project-scoped Chromium
profile is under `projects/<project-key>/cache/codex-app-profile`. An explicit
`--profile-dir` still wins without changing the Host state root. A dry-run
creates neither Host state nor a Chromium profile. Before a non-dry launch can
write either location, the launcher applies the same real-directory,
current-owner, and private-Home policy as ordinary configuration writes.
New default and explicitly selected Chromium profile directories are `0700`.
Phase 1 is renderer-only: a manifest-v4 entry with Node `services`, or a nearby
formal package descriptor with non-empty `dependencies`, is unavailable and
fails the candidate while retaining last-good. Developers must use the formal
package lifecycle for those Host/service/dependency graphs.

Both development forms start a launcher-owned loopback Vite server. CDP
installs a small bootstrap that imports the Vite preamble and entry over HTTP;
Vite's own WebSocket delivers subsequent HMR notifications. Host source modules
use Vite and React Refresh. A Host change outside a component refresh boundary
recreates the CordisX runtime in the same native document. Server-originated
Vite full-reload messages are translated into a CordisX-only restart. Upstream
client recovery after a lost connection, a failed circular import, or an initial
error overlay can still reload the document; those cases are not covered by
the ordinary HMR guarantee.

Local plugin source enters the same Vite ESM module graph as the development
Host. Vite watches only each entry's reachable modules. Named component-only
modules are transformed by the Host's React plugin and use React Fast Refresh,
preserving component state when the boundary accepts the update. Generated
projects keep lifecycle entry code and React page components in separate
modules so the default example exercises this path.

An entry, manifest, `apply()` implementation, or update that is not a safe
React refresh boundary invalidates the affected plugin entry and uses the
normal renderer stage/publish/complete/finalize generation transaction. The
old fiber is disposed and its contributions are cleaned up. Activation failure
rolls back to the previous generation, and a later edit can recover. A failed
rollback pauses further updates rather than publishing over an unresolved
transaction. Each renderer handles its own update; this development transport
does not claim an atomic transaction across multiple native windows.

Ready local plugins use the shared [development permission policy](development-permissions.md):
all declared Host permissions default to allowed before first mount and after
HMR, without persisting a user grant. Explicit denials and normal scope and
availability checks remain effective.

Initial bootstrap and plugin metadata/module validation must succeed before the
native Host is declared ready. Those failures are reported by the CLI;
subsequent transform or activation errors use Vite diagnostics and keep the
already-running plugin. Ready local-development metadata and source paths remain
Host-private. Public snapshots omit those paths. Config-file changes and Node
launcher/bridge changes require restarting the development command. Formal
package dependency graphs, Node services, and isolated Host DOM plugins are
outside this renderer development path.

The installed native page's CSP and loopback policy block Vite module and
WebSocket access by default. Before the development reload, CDP grants
`loopback-network` to the exact target origin (falling back to the Chromium
`local-network-access` permission name) and enables `Page.setBypassCSP`. Failure
and disposal restore the granted permission to `prompt`, disable CSP bypass,
and never change files inside the official application. The loopback Vite
server uses a per-launch unguessable base path and Vite's HMR token. JavaScript
responses reference separate source-map resources, so maps are fetched only
when requested.
Stopping the command disposes the development runtime, removes CDP installation
state, closes Vite, clears in-memory source maps and session state, and releases
only launcher-owned Host process/profile resources. A stable dependency cache
under `CORDISX_HOME/cache/native-vite` remains available to later launches of
the same CLI and workspace roots; symlinked or foreign-owned cache leaves are
rejected before Vite can use them. See
[`vite-native-development.md`](vite-native-development.md) for the requirement
ledger, current native evidence, and cleanup invariants.

New independent plugins begin with the published `create-cordisx-plugin`
scaffolder. The Agent infers a product slug, creates one normal project, and
then launches its generated entry through `cordisx dev <entry>`. CordisX does
not create or reuse a shared scratch plugin. Each generated project retains its
own package metadata, README, localization, tests, and future distribution
choices.

Creation remains private and `UNLICENSED` by default. Publication metadata is
requested only when the user asks to share or publish, and an already explicit
publication request is not followed by a redundant confirmation.

Before a direct-entry Host starts, CordisX deploys its bundled
Skills into the Host's effective `HOME` and projects two
launcher-owned environment facts into the process: `CORDISX_DEV_ENTRY` is the
absolute watched entry and `CORDISX_DEV_MODE` is `explicit-entry`. Plugin Dev
directs the in-session Codex agent to edit that exact scaffolded project and to
use only versioned public contracts. Saving the entry follows the normal
debounced candidate build, generation transaction, last-good retention, and
cleanup described above; neither the agent nor the Skill starts or restarts
CordisX.

Direct-entry development may carry one launcher-authenticated, Host-private
control grant for the maintained submit-celebration profile. The grant matches
the stable local-development source and plugin id plus the exact
`composer.toolbar.items` contribution/claim ids, `proxy` mode, priority, safe
binding lists, and `cordisx.composer-submit-celebration/v1` profile. It does
not authorize another contribution or another plugin. The normal Permission
Broker remains the authority for every non-matching extension-point request.
The grant is bundled only into the launcher-created renderer composition and
is omitted from public runtime/control snapshots.

Publishing is allowed only from a merged `main` commit tagged as
`v<semver>`. The single `.github/workflows/release.yml` workflow runs on that
tag in the `npm-release` GitHub environment, on a GitHub-hosted runner with
OIDC and no long-lived npm token. Each npm package configures that exact
repository, workflow filename, environment, and the `npm publish` action as
its trusted publisher.

One Git tag represents one repository release. The tag version must exactly
match both `cordisx` and `create-cordisx-plugin`, and those two public package
versions must match each other. They always publish together, in dependency
order. The release interface has no manual version or package-scope input.

The tag determines the npm dist-tag: a stable version publishes to `latest`;
an `alpha`, `beta`, or `rc` prerelease publishes to the matching channel.
Package `publishConfig` does not select a channel. The publisher passes both
the derived `--tag` and `--provenance` explicitly. A prerelease must not move
`latest`.

The workflow pins npm `11.11.0`, which supports OIDC and the repository's
remaining exact Git dependencies. npm 12 defaults to rejecting Git dependencies
(`EALLOWGIT`); adoption requires explicit validation of clean installs and
installed consumers before changing this toolchain. The Host consumes one exact
`@cordisx/protocol` registry version in its root, CLI, and private Channel
runtime workspaces.

Release and registry installs retain normal lifecycle preparation, matching
ordinary `npm ci` / `npx` behavior. In particular, the exact Channel Git
source builds its distribution in `prepare`; `--ignore-scripts` leaves its
public entry missing. Before publication, the workflow installs the lockfile,
runs the focused release-tag test, builds all release workspaces, validates
release metadata, and checks package allowlists.

The registry cannot atomically publish two packages. The workflow first checks
every package version that is already visible, submits every missing package in
dependency order without waiting for per-package visibility, and then converges
remote readback for the complete release set. A retry skips an already published
package only after its immutable registry tarball integrity, Git head,
repository metadata, license, bin, and engine metadata match the tagged commit
exactly. Provenance and selected dist-tags may still be propagating and are
verified during the bounded converged readback. Any immutable mismatch stops the
workflow.

The release workflow caches the prepared dependency and workspace outputs under
an exact commit and exact Node/npm toolchain key after release tests, build,
metadata validation, and package allowlist checks pass. A retry of the same tag
verifies and restores that artifact, then publishes with lifecycle scripts
disabled so a registry-only recovery does not reinstall or rebuild. A different
commit or toolchain cannot reuse the artifact.

Completion requires remote readback, not only `npm pack`: both selected
channel tags must resolve to the tagged version, prereleases must leave
`latest` on another version, and a stable release must move `latest` to the
tagged version. A clean temporary directory installs and runs both packages from
that channel, verifies the CLI setup and dry-run paths, invokes both scaffolder
command forms and all creator modes, installs each generated environment, runs
its checks, and validates its generated entry graph.

See [release recovery](release-recovery.md) for bounded registry propagation,
idempotent reruns, artifact reuse, and conflict handling.

### Beta licensing boundary

The repository and both public beta packages use the valid SPDX identifier
`AGPL-3.0-or-later` and include the verbatim GNU AGPLv3 text. Package metadata
does not invent a `WITH CordisX` expression. Each tarball also includes the
separate CordisX Independent Plugin Exception as an AGPLv3 section 7 additional
permission.

The exception covers independent plugins that use only expressly documented,
versioned public plugin interfaces, the interface declarations/types/schemas
reasonably necessary to implement such plugins, and the scaffolder's marked
template and generated result. Those plugins may be commercial and use author-
chosen licenses. It does not cover copying, embedding, modifying, repackaging,
or replacing the host/runtime/CLI/manager/launcher/adapter/scaffolder
implementation, a substitute host based on CordisX code, or private interfaces.

The public protocol schemas are licensed compatibly in `cordisx-protocol` and
expressly identified as interface material. The CordisX-specific exception is
not a standard SPDX exception and is not represented as OSI- or FSF-reviewed;
legal review is recommended before stable.

## Delivery order and PR boundaries

1. **Architecture PR** — this document only; no package or CLI behavior.
2. **Monorepo foundation PR** — private root workspace, move the existing
   package without behavior changes, preserve all imports/tests/builds, and add
   package-content allowlists.
3. **Home-config PR** — versioned schema, atomic setup/migration, default app,
   adapter registry, named profiles, shared/isolated launch plans, command
   parser, and focused tests. Codex remains the only launch-capable adapter.
4. **Scaffolder PR** — functional `create-cordisx-plugin`, fixtures, generated-
   project install/typecheck/test, and public SDK/protocol dependency boundary.
5. **Release PR** — license metadata, provenance, trusted publishing, release
   channels, tarball smoke, and exact version/tag automation.
6. **First publication** — publish `cordisx` and
   `create-cordisx-plugin`, verify registry ownership and clean-machine npx
   execution, then enable trusted publishing and restrict token access.
7. **Native distribution PRs** — signed launcher, update channel, and package-
   manager distribution reuse the same home config and profiles.
8. **CordisXMono coordination** — update the exact owning commit only after the
   compatible product and protocol commits are pushed, merged, and verified.

### Functional CLI home-config slice

Status: implemented and verified. The home-config PR is limited to the third
boundary above. It implements the
shared command parser, idempotent setup, strict version-1 home configuration,
atomic and user-only persistence, the adapter registry, named profile
resolution, and a serializable launch plan. `codex` is the only
launch-capable adapter in this slice. `claude-code` and every unknown adapter
fail explicitly without falling back to Codex.

Ordinary launch composes the explicitly configured trusted local plugins from
the home configuration and defaults to none. Existing repository-local
composition remains available only through `cordisx dev --config <path>`.
This PR does not publish to npm, implement `create-cordisx-plugin`, extract a
public launcher-core package, or ship a native app. Those remain the later PR
boundaries above.

Platform capabilities, structured UI, and localization work may land before
the mechanical monorepo move. The move must start from their merged commits so
parallel feature branches are not forced through path-only conflicts.

## Validation boundary

Automated validation covers:

- missing-config first launch and explicit idempotent setup;
- invalid JSON, unsupported versions, migration failure, atomic replacement,
  and restrictive file permissions;
- default-app and profile precedence;
- creation and reuse of a missing shared-Host profile;
- explicit shared/host-isolated choice and adapter launch-plan projection;
- unknown, unavailable, and launch-incapable adapter diagnostics;
- separation of CordisX arguments from arguments after `--`;
- workspace install, typecheck, unit/integration tests, and clean build;
- exact `npm pack` contents with no tests, source-only bin, private docs, or
  developer configuration leakage;
- temporary installation and execution of every package bin;
- generated plugin install, typecheck, test, pack, and manifest validation;
- release tag/version agreement, provenance, and registry maintainer readback.

Live validation covers an independent shared-Host Codex launch alongside the
ordinary Host, a `host-isolated` opt-in profile, manager visibility, shutdown
cleanup, and proof that the user's account data and ordinary host process were
not modified.
Claude Code or any other host requires its own adapter fixtures and live smoke
before its command example is described as implemented.

### macOS profile launch entries

`cordisx codex work --create-shortcut` performs the ordinary managed start or
reuse, then creates or updates
`~/Desktop/CordisX · Codex · work · Shared.app`. The entry is bound to the
canonical CordisX home, app, profile, and data mode. Opening it runs ordinary
`start` and activates the verified owned Host; it does not create another
entry.

The creation flag is a one-shot output operation and does not become a Host
argument. Explicit `--data`, `--executable`, and `--profile-dir` intent is
persisted. Entry creation rejects attach, system profile, dry run, debug
options, online DevTools, ephemeral npx installs, and Host arguments after
`--` before starting.

Private launch records and per-install runtime descriptors live under
`~/Library/Application Support/CordisX/shortcuts` with owner-only permissions.
Node, the CLI entry script, and launch paths are absolute; the app does not use
a shell. Finder moves and renames are resolved with bookmarks. Missing,
trashed, or unrelated same-name entries require explicit recovery rather than
being overwritten.

Automatic artwork combines the CordisX mark, the installed Host artwork, and
an optional bounded avatar bitmap read from the owned Host. Identity,
credentials, and remote avatar URLs do not cross the writer boundary. Finder
custom icons take precedence and are preserved.

For an entry-owned Codex launch on macOS, CordisX first verifies the installed
Host bundle and its Electron main-inspector fuse. A random loopback inspector
exists only while a fixed local Dock agent is installed into that exact owned
Host process; CordisX closes the inspector before publishing renderer
readiness. The agent reads owner-only PNGs and accepts only an authenticated
refresh command on a private Unix socket. It derives the primary icon outline
from macOS rendering of the generated app, keeps Host/avatar badges at their
notification-badge scale, and updates light and dark variants on live system
appearance changes. Ordinary managed starts without explicit entry metadata do
not enable the main inspector.

This first implementation guarantees the running icon for the Host process
opened by the entry. Dock pin management and behavior after that Host exits are
separate scope. The Check workflow builds the native helpers on macOS for both
`arm64` and `x64`, binds their source inputs and manifest to the exact candidate
SHA, and transfers the mode-preserving artifact into the Linux package job. The
package check rejects missing, changed, non-executable, or non-universal helpers
and verifies the related `.cjs`, `.css`, and `.html` resources in the npm
tarball. Final validation still requires the exact candidate's macOS runtime
evidence before publication.
