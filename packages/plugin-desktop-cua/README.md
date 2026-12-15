# `@cordisx/plugin-desktop-cua`

Standalone CordisX Desktop CUA Right-Side Review & Light-Interaction Pane plugin implementing `cordisx.conversation-pane/v1`.

## Capabilities

- **Unified Local & Remote Mesh Desktop Inspection**: Discovers local and paired Mesh nodes advertising `desktop-cua` via authenticated `/api/mesh/nodes` (with `/api/mesh/status` fallback) and `/api/mesh/nodes/:nodeId/capabilities`, invoking `desktop-cua` exclusively through `/api/mesh/nodes/:nodeId/capabilities/desktop-cua/invoke` without duplicating `cua-driver` process management.
- **Zero-Focus-Steal Background Observation & Control**: All `list_apps`, `list_windows`, `get_window_state`, `screenshot`, `click`, `double_click`, `scroll`, `type_text`, and `press_key` actions run in `background` delivery mode.
- **Adaptive Frame & AX-Tree Polling**: Fast refresh burst (~500ms) right after switching windows or interacting, calming to ~2500ms when idle, and automatically pausing when the document is hidden (`visibilitychange`) or the pane is inactive.
- **Accessibility-Tree Spatial Hit-Testing & Native Chinese-IME Review Comments**: Hover native controls to inspect `role · title · #element_index · W×H`, click a control or drag a custom selection box to open a local native React comment popover, crop the annotated region from the canvas, and submit structured review comments into the conversation draft or send immediately.
- **Fail-Closed Capability Access Gating**: Gracefully disables `轻操作` (`interact`) when the target Mesh node's `desktop-cua` policy is `view-only` or `comment-inspect`, with a direct link to `连接 / 节点与设备` (`/manager/mesh/nodes`).

## License

AGPL-3.0-or-later with the CordisX Independent Plugin Exception.
