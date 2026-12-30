---
name: cordisx
description: Route and complete CordisX user requests from one goal-oriented entry point. Use for installation, startup, configuration, Unified Agent Control Plane tasks (create, send, steer, interrupt, resume, SSE events across Codex, Claude Code, AGY, DSH, and Aiden, locally or across Mesh peer devices), paired SSH remote workspaces, managed-service policy (including Aiden background trace toggles), portable model-service export, Marketplace sources, installing or managing plugins, Channel connection listening/binding/sending, current CordisX documentation, experience-based Q&A, and creating, updating, debugging, or verifying a CordisX plugin. Select the relevant bundled guidance without asking the user to choose a lower-level Skill.
---

# CordisX

Start from the user's goal. Route to the smallest relevant bundled Skill, then
complete the work in the current task. Do not expose Skill selection as a
prerequisite or create another task merely to invoke a specialist.

The bundled revision and owning source for this entry are recorded in
[version.json](version.json).

When debugging the Codex App, use CordisX's authorized CDP/debug channel,
not Codex Computer Use/CUA. This restriction is specific to Codex App
debugging; it does not prohibit Computer Use for unrelated tasks. Follow the
[native debugging workflow](../cordisx-plugin-development/references/live-plugin-development.md#choose-debugging-tools-before-accessing-the-host).

## Choose guidance

- For installation, startup, configuration, Marketplace sources, installed
  plugin management, current or version-specific behavior, commands,
  compatibility, architecture, or public contracts, read
  [cordisx-docs](../cordisx-docs/SKILL.md).
- For CLI model-service export or transfer, read the
  [export guide's AI operation](https://raw.githubusercontent.com/cordisx/cordisx/main/.agents/docs/model-service-cli-export.md#ai-operation)
  before final export: handle the preparation's `choice-required` A/B response,
  honor the user's explicit include/exclude decision, and report missing values.
- For Claude Code, Antigravity, or DeepSeek Harness startup and Channel runtime
  selection, read the [native runtime guide](https://raw.githubusercontent.com/cordisx/cordisx/main/.agents/docs/terminal-model-services.md);
  for managed Antigravity Desktop (`cordisx start|status|restart|stop agy`),
  live multi-provider HTTPS gateway hot-switching (`cordisx agy provider`), and
  in-app CordisX MCP App / CDP modal & provider switcher, read
  [Managed Antigravity Desktop](https://raw.githubusercontent.com/cordisx/cordisx/main/.agents/docs/agy-managed-desktop.md).
  Check the installed executable and version; when the user requests setup,
  install a missing runtime or adapter using its official instructions. Preserve
  working installations and credentials, and explain any unsupported surface.
- For practical experience, known pitfalls, contextual tradeoffs, and
  evidence-backed workarounds, read
  [cordisx-qa](../cordisx-qa/SKILL.md).
- For plugin feasibility, creation, implementation, debugging, packaging, or
  verification, read
  [cordisx-plugin-development](../cordisx-plugin-development/SKILL.md).
- For Channel connection listing, chat bindings, message listening/history, or
  sending through a configured account, inbound image/audio/file/video handling,
  or bot-owned reactions, read [the Channel guide](references/channel.md).
- For the Codex Desktop in-app Manager modal (bottom-left rail entry above the
  `额度` / usage quota indicator), the direct browser fallback (`webOrigin` via
  `cordisx status` / `cordisx status codex default --json`), the independent
  management page, or a standalone background service, read
  [the management guide](references/management.md). Check the installed CLI's
  help and reuse the selected profile's existing owner before opening a page.
- For reproducible Channel memory/persona model validation, read
  [the Host-owned methodology](https://github.com/cordisx/cordisx/blob/main/.agents/docs/channel-memory-model-validation.md#durable-methodology-and-scenario-matrix).
  Separate persona core, style delivery and project CI/Protocol release evidence;
  use synthetic fixtures and existing authorized model configuration only.
- For creating, listing, inspecting, sending follow-ups to, steering active turns on,
  interrupting, resuming, or streaming events from tasks across Codex, Claude Code,
  AGY, DSH, and Aiden — locally or on remote Mesh peer devices (`cordisx mesh peers`,
  `cordisx task --node <name|nodeId|local|all>`, `cordisx codex chats send|steer|turn-status`,
  or authenticated loopback `/control-plane/v1` RPC/HTTP+SSE for tasks, model-service
  providers, and plugins), pairing remote SSH workspaces (`cordisx ssh-workspace`),
  or configuring managed-service Host policy (`managedServiceOptions.aiden.backgroundTrace`
  and `CORDISX_AIDEN_BACKGROUND_TRACE`), read
  [the Unified Control Plane guide](references/control-plane.md) and
  [the Host Control Plane specification](https://raw.githubusercontent.com/cordisx/cordisx/main/.agents/docs/control-plane.md).
  When Mesh Control Plane is available, deploy and manage remote tasks through
  `cordisx task --node` or unified MCP `session_*` tools rather than improvising
  ad-hoc raw SSH commands to spawn remote agents.
- For supplemental chat settings, explicit creation defaults, shared model-service
  commands, or MCP cross-session controls (including optional `node` Mesh targeting
  and `runtime: "aiden"` on the shared `ControlPlaneService` core) and pending
  questions, read
  [the bundled session guide](references/sessions.md) and
  [the Codex CLI guide](https://raw.githubusercontent.com/cordisx/cordisx/main/.agents/docs/codex-cli.md).
  Prefer native tools for ordinary chat operations; an omitted session never means
  global defaults, and Channel-originated mutations retain Channel authorization.
  Relay a pending answer or decision explicitly provided in the calling conversation
  without a second confirmation; do not invent an approval.
- To inspect what the user recently clicked, viewed, or annotated in CordisX sidebar
  panes (or list saved pane recordings and storage config), run `cordisx pane-activity summary`
  (or `tail` / `list` / `recordings`, auto-scoped to `CORDISX_CONVERSATION_ID`/`CORDISX_THREAD_ID`,
  or pass `--all` / `--since 15m` / `--json`).
- For programmatic AI UI & device orchestration — opening/focusing/updating/closing/listing
  Conversations right-side tabs (`cordisx pane open|focus|update|close|list`), discovering/starting
  CDP browsers (`cordisx browser discover|profiles|start --open-pane|stop`), or listing/connecting
  Mesh devices and capabilities (`cordisx device list|discover-ssh|connect-ssh|enable-capability`) —
  run the corresponding CLI with `--help` or `--json` (`--conversation` auto-defaults from
  `CORDISX_CONVERSATION_ID` / `CORDISX_THREAD_ID`).
- For a mixed request, use each relevant guide in dependency order. Resolve
  product facts before applying experience or changing plugin code.

If a referenced bundled Skill is unavailable, say which guidance is missing
and use the owning public documentation when it is accessible. Do not pretend
that every third-party Skill picker hides or automatically selects these
entries; this routing behavior applies when the `cordisx` entry is invoked.
Keep the sibling Skills normally discoverable and do not disable implicit Skill
selection.

## Preserve source roles

- Treat versioned documentation and public contracts as authority for product
  behavior. Do not turn a workaround or one user's observation into a product
  guarantee.
- Treat Q&A as contextual experience. State its applicability and evidence,
  and link the governing documentation when a rule has become normative.
- Keep repository contribution conventions separate from plugin admission.
  A third-party plugin may use a legal unscoped package name or the publisher's
  own scope; CordisX repository branches, scopes, approvals, and release steps
  apply only when that repository actually owns the work.
- Treat the user's requested goal as authorization for its normal necessary
  steps within the active tool, repository, and Host boundaries; do not ask for
  confirmation again at every reversible step. Do not infer unrelated grants
  or extend the request to an App launch, upload, publication, or release.

## Answer and act

For an informational request, remain read-only unless the user asks for a
change. For an installation, startup, configuration, source, or plugin-management
request, follow the version-compatible Docs instructions and perform the normal
steps covered by the request. Reuse available context and authorization instead
of asking the user to repeat setup details or approve each routine step.

For implementation, make the smallest supported change and select evidence
that matches the claim. Do not launch a native App merely because CordisX is
involved; native evidence is needed only for behavior that depends on the real
native Host path and when launching it is authorized.

Report state precisely. Keep these terms distinct:

- **implemented**: the source change exists;
- **tested**: named checks passed for the stated scope;
- **merged**: the owning repository accepted the change;
- **published**: a release artifact is available from its distribution source;
- **installed**: the relevant environment contains that artifact.

Do not imply a later state from an earlier one.
