# Build an SDK from an exact Host commit

Use Node 22.19 or newer, npm, Git, tar, and a POSIX shell. From a checkout of the desired
Host commit, run:

```sh
node scripts/prepare-sdk.mjs /absolute/path/to/new-sdk-build
```

The output directory must not exist. The builder archives `HEAD`; uncommitted
edits and an existing `node_modules` are never build inputs. It fetches every
Git dependency at the full commit in `package-lock.json`, materializes source
tarballs without lifecycle scripts, and runs `npm ci --ignore-scripts` against
a disposable lockfile with those local source references. Registry versions
and integrity hashes remain locked. No recursive Git `prepare` installation
is needed. Network access to GitHub and the configured npm registry is required.
The pack helper also uses a temporary no-op shell because npm 10 can invoke
`prepare` despite `--ignore-scripts`. This preserves manifests and enforces the
same explicit-build behavior when repacking installed packages without build source.

The builder restores the canonical manifests and lockfile, compiles the Host,
and builds the pinned Channel and CLIProxy plugins against that public Host SDK
using its installed build tools. Plugin-local `.bin` links select the locked
Host compiler and CLI Vite before npm can prepend an outer project's tools. It checks package exports, runtime manifest
digests, and service entry files before packing. This is a Host compatibility
build of unchanged plugin source, not a claim that each plugin's independent
development lockfile was installed.

The `packages` directory contains the CLI, creator, Protocol, Channel, and
CLIProxy tarballs. The CLI bundles complete Channel and CLIProxy runtimes plus Schemastery UI;
The CLI carries the built plugin packages under `dist/bundled-plugins` and
`cordisxSources` in both Host manifests plus `cordisxSource` in each bundled
plugin retain canonical Git commit refs. Channel and CLIProxy are deliberately
absent from Host dependencies: both plugin repositories use Host as a build
dependency, so declaring either plugin as a Host Git dependency creates an
unbounded prepare cycle for external Git consumers.
Protocol remains a shared dependency because its unique-symbol types must have
one module identity across Host and consumer imports. The standard SDK build
downloads the official Protocol tarball pinned by the Host, verifies its SHA-512
integrity, and distributes those exact bytes. To test a local checkout at the
same package version, add `--experimental-protocol <source>`. The SDK records
the experimental source digest and distributes that snapshot's tarball.
Consumers can install the CLI without rebuilding the Git plugins. When
using the Protocol tarball directly, consumers must apply one npm
override for that same package throughout the dependency graph.
`sdk-evidence.json` records the Host commit, all Git inputs, Node/npm versions,
and SHA-256 and SHA-512 hashes. The retained `host` directory can run the normal
Host validation gates. Bootstrap tarballs are incomplete build inputs and must
never be distributed as plugin artifacts.

CLI and creator builds normalize executable entry permissions to `0755`, so a
previous npm bin link cannot change subsequent tarball bytes. Reproducibility
should be checked by comparing output hashes from independent clean builds
with the same Node/npm versions; a successful packaging command alone is not a
passing full Host check or native application smoke test.
