# CordisX documentation

Agents helping end users start at [llms.txt](../../llms.txt), then read only the
topic needed below. Repository maintenance still starts at `AGENTS.md`.

This is the public, aggregatable source for Host product explanations, guides,
and implementation references. Choose an entry by the task below. A reference
may describe compatibility, experimental, or unavailable paths; its stated
scope and evidence do not imply that every path is released or user-accepted.
Historical plans and delivery records are grouped separately and retain their
original evidence states.

Normative plugin contracts belong in `cordisx/cordisx-protocol`; private or
provisional planning belongs in `cordisx/roadmap`. Host references describe the
implementation of those contracts, not a second public specification.

## Use CordisX

| Document                                                    | Type      | Use it for                                                              |
| ----------------------------------------------------------- | --------- | ----------------------------------------------------------------------- |
| [product-overview](product-overview.md)                     | Overview  | Product scope, background, ecosystem, and licensing                     |
| [product-overview.zh-CN](product-overview.zh-CN.md)         | Overview  | Simplified Chinese product overview                                     |
| [getting-started](getting-started.md)                       | Guide     | Installation, local setup, launch modes, examples, and smoke commands   |
| [local-candidate-acceptance](local-candidate-acceptance.md) | Guide     | Pack, install, and validate an unpublished local candidate safely       |
| [local-diagnostics](local-diagnostics.md)                   | Reference | Private structured journal, 72-hour retention, bounds and evidence gaps |
| [startup-qa](startup-qa.md)                                 | Guide     | Startup troubleshooting                                                 |
| [startup-qa.zh-CN](startup-qa.zh-CN.md)                     | Guide     | Simplified Chinese startup troubleshooting                              |
| [user-experience-qa](user-experience-qa.md)                 | Guide     | Evidence-backed usage questions, pitfalls, and practical tradeoffs      |

- [Export model services from the CLI](model-service-cli-export.md): portable service/model selection, private output, and target Manager import.
- [Use native runtimes with CordisX model services](terminal-model-services.md): supported native clients, installation, launch-time service selection, and per-run instructions.
- [Managed Antigravity Desktop](agy-managed-desktop.md): managed `agy` Desktop profile lifecycle, local multi-provider HTTPS gateway with live hot-switching, native MCP App (`CordisX`), and CDP modal/provider switcher.
- [Unified Agent Control Plane](control-plane.md): symmetrical loopback HTTP/JSON+SSE and `cordisx task` / `cordisx codex chats send|steer` CLI across Codex and ACP runtimes, two-tier trust boundary, and legacy schema convergence roadmap.
- [Supplemental Codex CLI and tools](codex-cli.md): session execution settings, explicit creation defaults, provider-aware operations and shared service management.
- [Independent manager](independent-manager.md): local browser management, owner scope, lifecycle, and candidate limitations.
- [Automatic approval review models](approval-review-models.md): profile startup routes, same-provider review and native limitations.

## Develop and inspect plugins

| Document                                              | Type                   | Use it for                                                                                            |
| ----------------------------------------------------- | ---------------------- | ----------------------------------------------------------------------------------------------------- |
| [vite-native-development](vite-native-development.md) | Guide / reference      | Vite graph, update boundaries, and native development evidence                                        |
| [ui-playground](ui-playground.md)                     | Guide                  | Local UI and scenarios, configuration, and evidence limits                                            |
| [plugin-react-runtime](plugin-react-runtime.md)       | Reference              | Shared React authoring, controlled body seats, and lifecycle                                          |
| [plugin-visuals](plugin-visuals.md)                   | Reference (unreleased) | Owner-scoped decorative renderers, opaque data, theme, generation visibility, and failure containment |
| [plugin-configuration](plugin-configuration.md)       | Reference              | Schema forms, persistence, apply scopes, secrets, and recovery                                        |
| [service-configuration](service-configuration.md)     | Reference              | Launcher service schemas, credentials, and restart planes                                             |
| [plugin-devtools-console](plugin-devtools-console.md) | Reference              | Plugin-scoped Console attribution, coverage, privacy, and lifetime                                    |
| [agent-trace-showcase](agent-trace-showcase.md)       | Reference              | Development-only Trace plugin, Timeline, fixtures, and validation scope                               |

## Host development checks

- [Host testing](testing.md): local test selection, CI groups, and test necessity.
- [Progressive startup](progressive-startup.md): workspace readiness, per-capability preparation, caller waits, configuration, and native adapter work.
- [Provider-aware task creation assessment, 2026-10-28](history/agent-provider-task-creation-2026-10-28.md):
  unavailable native creation/registration seam, requirements and remaining acceptance gates.
- [Agent creation with a configured provider](native-agent-task-creation.md):
  experimental native task adapter, operation identity and retained acceptance gates.

- [Independent Codex adapters](codex-adapters.md): exact trusted intake, compatible module combinations, local cache, activation and independent releases.

## Understand runtime composition and delivery

| Document                                                        | Type                   | Use it for                                                                        |
| --------------------------------------------------------------- | ---------------------- | --------------------------------------------------------------------------------- |
| [architecture](architecture.md)                                 | Overview               | Runtime planes, ownership, trust, and detailed-reference navigation               |
| [launcher-runtime](launcher-runtime.md)                         | Reference              | Node/CDP composition, exact authority, durable state, and services                |
| [renderer-runtime](renderer-runtime.md)                         | Reference              | Renderer, conversation, adapter, routing, Manager, and trust integration          |
| [distribution-and-cli](distribution-and-cli.md)                 | Reference              | CLI grammar, launch profiles, package ownership, and release contract             |
| [sdk-source-packaging](sdk-source-packaging.md)                 | Guide                  | Exact-source SDK bootstrap, complete runtime bundles, and artifact evidence       |
| [dynamic-plugin-lifecycle](dynamic-plugin-lifecycle.md)         | Reference              | Dynamic package generations, activation, rollback, and cleanup                    |
| [managed-service-web-entry](managed-service-web-entry.md)       | Experimental reference | Dedicated webpage discovery, endpoint ownership, renderer bindings, and cleanup   |
| [development-permissions](development-permissions.md)           | Reference              | Automatic generation-scoped permissions for verified local plugin development     |
| [local-plugin-paths](local-plugin-paths.md)                     | Proposal               | Future secondary view over configured local plugin entry paths                    |
| [dynamic-package-store](dynamic-package-store.md)               | Reference              | Source intake, private transactions, permissions, and leases                      |
| [plugin-bundles](plugin-bundles.md)                             | Reference              | Bundle claims, lifecycle coordination, permission merging, and Manager projection |
| [showcase-capture-integration](showcase-capture-integration.md) | Guide                  | Host support for website-owned capture workflows and artifacts                    |

## Design Host UI and extension points

| Document                                                                    | Type                           | Use it for                                                                      |
| --------------------------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------- |
| [conversation-ui-boundary](conversation-ui-boundary.md)                     | Reference / dated audit        | Plugin page ownership, shared primitives, Shell retirement candidates and gates |
| [data-contribution-routing](data-contribution-routing.md)                   | Reference                      | Structured shell records, pages, outlets, localization, and routing             |
| [extension-point-management](extension-point-management.md)                 | Reference                      | Surface/outlet catalogs, diagnostics, and point policy                          |
| [ui-extension-catalog-codex-adapter](ui-extension-catalog-codex-adapter.md) | Reference                      | Host-neutral catalog, Codex adapter availability, and verification matrix       |
| [manager-content-design](manager-content-design.md)                         | Reference                      | Host UI hierarchy, navigation, controls, layout, and accessibility              |
| [manager-settings-tabs](manager-settings-tabs.md)                           | Compatibility reference        | Stable Settings content-tab seam and honest not-mounted behavior                |
| [manager-settings-navigation](manager-settings-navigation.md)               | Reference                      | Contributed first-level Manager destinations and standard page composition      |
| [host-collections](host-collections.md)                                     | Reference                      | Host-owned list/detail collections, actions, search, and lifecycle              |
| [host-form-system](host-form-system.md)                                     | Reference                      | Host form primitives, TDesign adapter, theme, layout, and validation            |
| [schemastery-ui](schemastery-ui.md)                                         | Reference                      | Form-engine package boundary, presenters, and layout semantics                  |
| [host-icon-theme](host-icon-theme.md)                                       | Reference                      | Icon provider handles, preference persistence, and renderer synchronization     |
| [icon-theme-manager-token-map](icon-theme-manager-token-map.md)             | Reference / recorded decisions | Manager semantic icon seats and retained acceptance-map entries                 |
| [ui-copy-principles](ui-copy-principles.md)                                 | Reference                      | Concise product copy, localization, diagnostics, and review principles          |
| [ui-copy-catalog](ui-copy-catalog.md)                                       | Reference / historical scan    | Copy inventory and explicitly dated integration observations                    |

## Understand authority, Agent, Channel, and Marketplace features

| Document                                              | Type                   | Use it for                                                                                             |
| ----------------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------ |
| [platform-capabilities](platform-capabilities.md)     | Reference              | Platform service, Permission Broker, adapter availability, and transport                               |
| [publisher-grants](publisher-grants.md)               | Reference              | Device-bound PublisherGrant authority, persistence, and optional registry                              |
| [multi-provider-sessions](multi-provider-sessions.md) | Reference              | Provider Fleet, structured identities, independent connections, and CLIProxyAPI                        |
| [native-model-providers](native-model-providers.md)   | Experimental reference | Managed native providers, Model services settings, composer selection, and plugin supplemental actions |
| [shared-model-services](shared-model-services.md)     | Experimental reference | Model services declared once for Codex and Claude, `cordisx start claude`, and the Codex–Claude bridge |
| [agent-events](agent-events.md)                       | Reference              | Session/Agent events, messaging, permissions, and private adapter boundary                             |
| [native-agent-context](native-agent-context.md)       | Reference              | Native definition delivery, resume, event correlation, and evidence boundaries                         |

- [Host Agent task creation](agent-task-creation.md): execution context, durable operation correlation, and native audit.
  | [agent-history](agent-history.md) | Reference | Read-only durable history, paging, deduplication, redaction, and ownership |
  | [agent-loop](agent-loop.md) | Experimental reference | Principal-bound AgentLoop path, catalog resolution, and unsupported boundaries |
  | [channel-runtime](channel-runtime.md) | Reference | Node Channel services, bindings, adapters, reliability, and evidence scope |
  | [marketplace-source-management](marketplace-source-management.md) | Reference | Source management, cache behavior, and Manager information architecture |
  | [marketplace-trust-and-ranking](marketplace-trust-and-ranking.md) | Reference | Official/Certified dimensions, revocation, search, and projection |

- [Independent adapter candidate, 2026-11-02](history/codex-adapter-2026-11-02.md): initial requirement ledger and evidence boundaries.

## Read historical plans and delivery evidence

- [Host manifest startup window](history/host-manifest-startup-2026-09-23.md):
  bounded retries, renderer cancellation, and source/native evidence boundaries.
- [Model service preferences, 2026-09-25](history/model-service-preferences-2026-09-25.md):
  local PREF / UX-6 checkpoint, consumer APIs, and pending integration gates.
- [Provider roundtrip repair, 2026-09-25](history/provider-roundtrip-repair-2026-09-25.md):
  stale native resume fencing, focused fixture evidence, and remaining native acceptance boundary.

| Document                                                                                                | Type                        | Use it for                                                            |
| ------------------------------------------------------------------------------------------------------- | --------------------------- | --------------------------------------------------------------------- |
| [development-plan](development-plan.md)                                                                 | Historical plan             | Recorded stages and feasibility observations; not the current roadmap |
| [manager-feedback-ledger-2026-08-26](manager-feedback-ledger-2026-08-26.md)                             | Historical delivery record  | 2026-08-26 requirement batch and its retained evidence states         |
| [certified-dom-permission-ledger-2026-08-30](certified-dom-permission-ledger-2026-08-30.md)             | Historical candidate record | 2026-08-30 candidate SHAs, local checks, and pending gates            |
| [managed-service-runtime-handoff-2026-09-09](managed-service-runtime-handoff-2026-09-09.md)             | Historical candidate record | 2026-09-09 local checkpoint, focused evidence, and pending gates      |
| [provider-profile-sync-2026-09-23](history/provider-profile-sync-2026-09-23.md)                         | Historical delivery record  | SYNC-1..5 Host implementation scope, plan, and retained evidence      |
| [model-service-capability-evidence-2026-09-25](history/model-service-capability-evidence-2026-09-25.md) | Historical evidence record  | UX-7..9 Responses eligibility and provider catalog evidence           |
| [managed-provider-file-storage-2026-09-25](history/managed-provider-file-storage-2026-09-25.md)         | Historical candidate record | FILE-STORE plaintext profile persistence and focused evidence         |

- [Unified notifications delivery, 2026-09-10](notification-delivery-2026-09-10.md): dated candidate implementation and verification evidence.

## Maintainer and artifact entry points

- [Local runtime resource maintenance](../rules/local-runtime-resources.md):
  installation roots, configured previews, bounded compilation caches, and
  cleanup after validation; operator rules rather than automatic Host behavior.

- [CI validation and diagnosis](ci-validation.md): scope selection, Skill package checks, and slow-phase diagnosis.

- [Release recovery](release-recovery.md): registry propagation, idempotent reruns, prepared artifact reuse, and conflict diagnosis.

- [Native debugging and recovery](native-debugging-runbook.md): launch stages,
  debug switches, durable identity and targeted Shell/sidebar diagnosis.

[AGENTS.md](https://github.com/cordisx/cordisx/blob/main/AGENTS.md) routes maintainers to repository rules;
[CONTRIBUTING.md](https://github.com/cordisx/cordisx/blob/main/CONTRIBUTING.md) records contribution terms. Those
instructions are not public product reference material.

Package READMEs, including [the CLI](https://github.com/cordisx/cordisx/blob/main/packages/cli/README.md), stay beside
their published artifacts. [Example READMEs](https://github.com/cordisx/cordisx/blob/main/examples/plugins/hello-toolbar/README.md)
explain individual demos. The bundled
[CordisX entry Skill](https://github.com/cordisx/cordisx/blob/main/skills/cordisx/SKILL.md),
[user-experience Q&A Skill](https://github.com/cordisx/cordisx/blob/main/skills/cordisx-qa/SKILL.md),
and [plugin-development Skill](https://github.com/cordisx/cordisx/blob/main/skills/cordisx-plugin-development/SKILL.md)
keep their task guidance together for installed use. The separately owned Docs
Skill supplies standard documentation navigation. These artifacts may summarize
a feature and link to its owning reference without duplicating normative product
or protocol sources. Availability depends on the installed CordisX version.

- [Composer controlled visuals](composer-visuals.md): experimental probe/runtime checkpoint and remaining production integration.
- [Plugin Agent tools](plugin-agent-tools.md): restricted CLI invocation, Skill resources, and current integration limits.

- [Public presentation capabilities](public-presentation-capabilities.md): exact entity settings, Host route links, and controlled Markdown editing.
- [Local usage projection](local-usage.md): metadata-only usage, persistence and current coverage.

- [Entity execution contexts](entity-execution-contexts.md): owned project/projectless defaults, native project authority and first-task context.
- [Plugin HTTP](plugin-http.md): Host consent, origin-bound transport and lifecycle.

- [Restricted content](restricted-content.md): validated scene rendering and current-owner action dispatch.

- [Controlled AgentLoop](agent-loop-control.md): independent game workspaces, deadlines and exact turn interruption.
- [Work usage](work-usage.md): separate ledger and conservative game-source exclusion.

- [Plugin notifications](notifications.md): public operation feedback, card interactions and user rules.

- [Plugin dialogs](dialogs.md): Host-owned chrome with full JSX bodies and owner-bound operations.

- [Isolated game UI](isolated-game-ui.md): experimental opaque-frame HTML bridge and its execution limits.
- [Current user display profile](current-user.md): read-only native profile adaptation, safe inline avatars and opaque local subjects.

- [Page header actions](page-header-actions.md): versioned visuals and command menus.

- [Managed source authentication](managed-source-auth.md): explicit peer pins, native account fences and Launcher work submission.

- [Host-profile local wallet authority](local-wallet-auth.md)
- [Developer script model sources](script-model-source.md): Host-owned configuration, manual execution, validation and lifecycle.
- [Local wallet spending](wallet-spend.md): experimental native consent, authenticated Node provider and canonical local commerce.

- [Standalone services](standalone-services.md) — run plugin backends and the model API without an App or Agent.
- [Local model and Agent API](local-model-api.md) — experimental loopback API candidate.

- [Channel CLI and chat bindings](channel-cli.md): configured-runtime message tools, persistent bindings and receipt reconciliation.
- [Channel runtime handoff](channel-runtime-switch.md): switch a working Channel binding, hand off context and inspect its status.
- [Independent Channel forwarding](channel-forward.md): single/merge/native-topic operation choice, source/target permissions, platform restrictions and durable receipts.
- [Scoped remote message search](channel-message-search.md): exact conversation/time filters, authoritative hit verification, bounded pagination, and read authorization.
- [Channel media and reactions](channel-media-reactions.md): model capability boundaries, bot-owned reaction CLI, completion mapping and event context.
- [Channel message operations](channel-message-operations.md): scoped lifecycle writes, read-user/reaction pages, restricted card updates and operation discovery.
- [Bounded Channel card actions](channel-card-actions.md): explicit owned notice publication, durable uncertainty fences and generation-local normalized readback without task dispatch.
- [Typed richtext v3](channel-typed-richtext-v3.md): actual Node acquisition, scoped image preflight, native links, standalone inline code and frozen facade compatibility.
- [Channel memory proposal](channel-memory-design.md): scoped directory-backed memory design, partial local CLI implementation and remaining authority gates.
- [Channel memory real-model scenarios](channel-memory-model-validation.md): durable Host-owned harness, setup/approval boundaries, persona core versus style-delivery matrix, model/tool metrics and reproducible synthetic evidence.
- [Channel memory Protocol handoff](channel-memory-protocol-handoff.md): exact owner contract contribution and Host integration files for coordinated delivery.
- [Context threshold and live continuation](context-threshold-continuation.md): effective compaction budget, observed usage, and target-ready handoff boundaries.
