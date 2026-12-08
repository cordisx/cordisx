# CordisX management and service entry

Use the CLI installed for the user's CordisX profile. Check `cordisx --help`
first: older releases may not have the independent Manager command. Consult the
[Host documentation index](https://raw.githubusercontent.com/cordisx/cordisx/main/.agents/docs/README.md)
and the matching release's guides when a command or capability is absent.

In a CordisX-launched Codex Desktop window, the CordisX sphere button sits in
the **bottom-left navigation rail footer, immediately above the circular usage
quota (`额度`) indicator** (above the account avatar). Clicking it opens the
active profile's live CordisX Web Manager (`webOrigin`, e.g.
`http://127.0.0.1:<port>/manager/plugins`) inside an in-app modal popup on any
page (including `新聊天` / New chat), keeping the frame alive when dismissed for
instant reopening and providing an **Open in browser** (`在浏览器中打开`) action.
If an upstream Host UI update or environment restriction ever prevents the
bottom-left Desktop entry from appearing or opening, instruct the user to check
the live `webOrigin` URL via `cordisx status` or
`cordisx status codex default --json` and open
`http://127.0.0.1:<port>/manager` (or `/manager/plugins`) directly in their
browser.

Open the local management address shown as `webOrigin` in service status or
`webEntry` on service startup directly in a browser; it needs no temporary entry.
To open it through the CLI when the selected profile has a running owner, use
`cordisx web`, `cordisx manager` or `cordisx manager open --profile <id>`. The
command requests the default browser; a successful request does not prove the page opened. The
independent Manager is currently unavailable on Windows. The commands
`cordisx manager start`, `cordisx manager status`, and
`cordisx manager stop` control only that management process, accept
`--profile <id>`, and do not stop the profile owner. The management process
ends when its owner goes away. For a terminal without a browser,
`cordisx manager open --print-url` prints the direct local address; an explicitly
deployed network gateway may instead issue a temporary URL. Do not guess a port,
disclose a temporary URL or token in chat, or expose the service to the network
without a requested deployment. An open page is
not proof that every plugin, operation, or client adapter is available.

The installed CLI also supports `cordisx start --mode service` and
`cordisx status --mode service --json` for a standalone owner; see the
[service-mode guide](https://raw.githubusercontent.com/cordisx/cordisx/main/.agents/docs/standalone-services.md)
for profiles and limitations. The Manager command does not start a missing
owner. Starting service mode is not required when the existing App already owns
the selected profile, and the existing modes cannot simultaneously own that
profile. Preserve the user's App, conversations, credentials, and profile; do
not stop or restart an existing instance merely to
open the page. If the CLI reports an ownership conflict, explain the actual
state instead of starting a second owner or claiming multiple clients are
connected. Only launch a service or page as part of the user's requested work.

An agent already running under CordisX can inherit `CORDISX_SUPERVISOR_*` and
`CORDISX_DOCK_*` variables for its parent process. They are not credentials for a
new launch; remove those internal variables from the child process environment
before invoking launch or dry-run commands. Preserve the user's `HOME`,
`CODEX_HOME`, and `CORDISX_HOME`. If a non-default CordisX home or profile is in
use, identify it through the existing integration status and select it
explicitly rather than guessing.

Treat model services as shared only where the Host reports that capability.
Codex, Claude Code, and other clients retain their own sessions, connection
status, native capabilities, and model selections. Report pending or
unavailable operations without presenting them as applied. Removing a model
service retains its environment variable because plugins and clients may still
use it; avoid promising that the credential has been removed.

Where the current Host reports a verified active packaged Channel service, the
preview may offer user-entered Feishu/Lark credentials, tenant confirmation and
connection enablement. Let the user enter the secret and confirm the operation in
the page. Check the actual Host state before claiming the controls are available;
connection deletion is not provided by this preview.

For programmatic loopback administration of runtimes, tasks, model-service
providers, plugins, paired SSH workspaces (`cordisx ssh-workspace`), and
Host-enforced managed-service policies such as
`managedServiceOptions.aiden.backgroundTrace` / `CORDISX_AIDEN_BACKGROUND_TRACE`,
follow [the Unified Control Plane guide](control-plane.md).
