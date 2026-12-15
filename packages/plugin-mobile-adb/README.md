# `@cordisx/plugin-mobile-adb`

Standalone CordisX Android ADB Right-Side Review & Light-Interaction Pane plugin implementing `cordisx.conversation-pane/v1`.

## Capabilities

- **Unified Local & Remote Mesh Android Inspection**: Discovers local and paired Mesh nodes advertising `mobile-adb` via `/api/mesh/nodes` (with `/api/mesh/status` fallback) and `/api/mesh/nodes/:nodeId/capabilities`, listing USB (`carrier: 'usb'`) and wireless TCP/IP (`carrier: 'adb'`) Android phones automatically projected into CordisX Mesh.
- **Android `uiautomator` Widget Hit-Testing & Native Chinese-IME Review Comments**: Parses `uiautomator` XML view hierarchies (`bounds="[x1,y1][x2,y2]"`), finds the deepest matching widget at `(x, y)` with smallest-area tie-breaking, opens a local native React comment popover for 100% native Chinese IME composition, crops the annotated region PNG, and submits structured widget metadata into the left conversation.
- **Adaptive Frame Polling & Live Visual Operation Effects**: Fast refresh burst (~600ms) right after tap/swipe/navigation interactions, relaxing to ~2500ms when idle, and pausing automatically when hidden. Renders crisp monochrome tap ripples, long-press rings, directional swipe trails, and masked key/typing badges aligned with CordisX's visual action overlay contract.
- **Fail-Closed 5-Tier Capability Gating**: Disables `轻操作` (`interact`) when the selected Mesh node's `mobile-adb` policy is `view-only` or `comment-inspect`, with clear USB debugging / `adb connect` guidance and a direct link to `连接 / 节点与设备` (`/manager/mesh/nodes`).

## License

AGPL-3.0-or-later with the CordisX Independent Plugin Exception.
