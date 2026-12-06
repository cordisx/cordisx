# Shared React plugin runtime

Status: implemented and verified. Production-bundle,
immutable-package, lifecycle, fresh scaffold, and isolated browser Playground
evidence is recorded below.

## Product decision

CordisX plugins can write page bodies directly in React. The Host provides the
React 19 singleton, JSX runtimes, root lifecycle, theme projection, error
boundary, and a small set of CordisX components. A plugin installs only
`cordisx`; it does not install `react`, `react-dom`, React type packages, or a
component library.

This is a React API, not a framework-neutral compatibility layer. CordisX does
not preserve older private React imports, accept plugin-bundled React copies,
adapt other view frameworks, or provide version negotiation. A plugin bundling `react`, `react-dom`, `tdesign-react`, or
`tdesign-icons-react` into its renderer artifact fails the CordisX build.
Third-party component dependencies may declare React peers; the launcher
resolves those peer imports to the same Host React singleton. Plugin authoring
imports still use `cordisx/react`.

## Authoring surface

Plugin source imports React and JSX types/runtime from `cordisx/react` and Host
components from `cordisx/ui`:

```tsx
import { defineReactPage, useState } from 'cordisx/react'
import { Button, Card, Heading, Stack, Text } from 'cordisx/ui'

const mount = defineReactPage(({ t }) => {
  const [count, setCount] = useState(0)
  return (
    <Card>
      <Heading>{t('page.title')}</Heading>
      <Text>{count}</Text>
      <Button variant="primary" onClick={() => setCount(value => value + 1)}>
        Add
      </Button>
    </Card>
  )
})
```

`defineReactPage` returns the existing page-v3 mount function. The plugin still
registers its localized page and route through `ctx.pages` and `ctx.routes`.
No protocol revision is needed: page-v3 already assigns a trusted local plugin
a bounded body seat while retaining Host ownership of route state and chrome.

For a `chrome: 'body-only'` page, the shared React root fills its bounded seat
with zero outer padding. Standard pages retain the default inset. Plugins own
spacing inside their body; they must not compensate by styling Host ancestors.
Public `Icon` names prefixed with `host:` resolve through the shared Host icon
theme, just like the role/session/relationship aliases.

The initial `cordisx/ui` set is deliberately small:

- `Button`
- `Card`
- `EmptyState`
- `Heading`
- `Stack`
- `Text`

These are semantic CordisX components, not re-exports of a third-party design
system. Their DOM, accessibility defaults, CSS, theme tokens, and future visual
changes remain Host-owned.

A page whose controls stay visible while its lists scroll may use `Stack fill`
as its body root. The runtime marks that stack and extends the Manager's bounded
height through the page mount chain. Its children must explicitly own scrolling
and use `minHeight: 0` when they share the remaining height. Ordinary stacks keep
the existing whole-body scrolling behavior. `PanZoomCanvas fill` keeps the same
layout treatment.

Complex modal bodies use `Dialog` and `DialogProvider`; commands can register a
React body with `defineDialog`, then open it through the owner-bound `dialogs`
service. Header/footer remain structured Host chrome. See [plugin dialogs](dialogs.md)
for this experimental capability's provider version, JSX context behavior and
lifecycle contract.

### `WorkspaceColumns`

`WorkspaceColumns` is an experimental public `cordisx/ui` component in the
current development candidate; it has not yet been merged, released, or verified
across all scenarios. It renders `main` React content alongside optional
`middle` React content, using `middleLabel`, `mainLabel`, and `separatorLabel`
for accessibility and allowing users to resize the split with the keyboard.
`narrowView` and `onNarrowViewChange` control narrow-viewport display, with an
optional `narrowBackLabel`; on narrow viewports, the hidden side stays mounted.

```tsx
import { defineReactPage } from 'cordisx/react'
import { Card, Text, WorkspaceColumns } from 'cordisx/ui'

const mount = defineReactPage(() => (
  <WorkspaceColumns
    middleLabel="Navigation pane"
    mainLabel="Detail pane"
    separatorLabel="Resize columns"
    middle={
      <Card>
        <Text>Example item</Text>
      </Card>
    }
    main={
      <Card>
        <Text>Example details</Text>
      </Card>
    }
  />
))
```

In the standalone Manager, the Host uses this shared component layout to place
its own page header above the middle column; other hosts preserve their normal
header layout. Plugins may enable `middleCollapsible` (controlled via
`middleCollapsed` / `onMiddleCollapsedChange` or uncontrolled via
`defaultMiddleCollapsed`) while the Host retains header rendering, layout,
focus, lifecycle cleanup, and collapse-control ownership. To place actions
beside the Host collapse control, declare serializable `page.headerActions` on
`CORDISX_PAGE_SCHEMA_V4` referencing plugin-registered `ctx.commands`;
`WorkspaceColumns` rejects arbitrary header React nodes, DOM handles, styles, or
render/event callbacks at runtime. `WorkspaceColumns` provides layout only—it
does not supply session data, routing, permissions, or execution capabilities,
which plugins still manage through the appropriate public APIs without modifying
Host-private DOM or CSS.

### `Popover` and `MarkdownEditor`

`Popover` is a local development candidate in `cordisx/ui` and has not been
released; plugins targeting older Hosts should feature-detect it and provide a
fallback. It accepts controlled `open` and `onOpenChange`, `trigger` and
`content`, optional `placement` (`'top' | 'bottom'`) and `align`
(`'start' | 'end'`), and `role` (`'menu' | 'listbox' | 'dialog'`) with
`aria-label`. The Host manages the popover container, projects the active Host
theme, clamps and flips positioning within the viewport, and dismisses on
`Escape` (restoring focus to the trigger) or outside pointer interaction.

`MarkdownEditor` in `cordisx/ui` also accepts an optional `maxLength` prop,
which is forwarded to the underlying `<textarea>`. Older Hosts may ignore this
prop, and `maxLength` support cannot be feature-detected from the component
function; when support cannot be confirmed, plugins requiring a strict
character limit should use a fallback that preserves the limit.

### `BrandIcon`

`BrandIcon` is a local development candidate in `cordisx/ui` and has not been
released; plugins targeting older Hosts should feature-detect it and fall back
to `Icon` or inline neutral marks. It accepts `kind`
(`'runtime' | 'provider' | 'model'`), optional `id`, `label` (checked only by
the Host's strict model matcher, never used to infer provider or runtime
brands from custom display names), optional `icon` (`BrandIconV1`), and `size`
(`14 | 16 | 18 | 20`, defaulting to `16`). The Host renders verified brand
artwork with automatic light/dark adaptation and falls back to neutral Host
icons when no brand identity can be established cleanly.

## Search controls

`SearchableMenu` is a controlled selector from `cordisx/ui`. Supply an accessible
trigger and ordered items with stable IDs. Mark the selected item and handle
`onSelect(id)` in the consumer. Each search term matches against labels, IDs
and additional `searchText` terms. Filtering preserves the order supplied by
the catalog. Localize the search, clear and empty-state labels.
`searchable="always"` keeps the search row visible. With `searchable="auto"`,
the row appears when the item count exceeds `searchThreshold`, which defaults
to five. The Host provides the scrollable list, keyboard navigation and focus
return. The native provider and model menus use the same choice buttons,
leading icon slot and selected checkmark as the public menu. Each surface
retains its own disabled conditions and selection handler.

Build with an SDK that exports `SearchableMenu` and run on a Host generation
that provides it. For a plugin supporting older Hosts, check the public export
before rendering and keep a usable selection control available when it is absent.
Model discovery, authorization and submission use their respective Platform
contracts independently of this React component.

The public `SearchField` from `cordisx/ui` accepts controlled `value` and
`onChange`. Opt into `clearable` to replace the browser cancel glyph with the
Host close icon. When the nonempty field can be edited, activating that button
calls `onChange('')` once and focuses the input. The plugin updates its controlled
value as usual. Disabled and read-only fields cannot clear. `clearLabel` supplies
the accessible name and tooltip, defaulting to `Clear search`; localize it in
the consuming plugin. An empty field has no clear action. Clicking the search
icon or row spacing focuses the input. Without `clearable`, existing native
search cancel behavior is preserved. The Host owns these controls and styles;
plugins need no input ref or private CSS selectors.

## Runtime and ownership

The immutable package path consumes the plugin's Vite ESM graph with automatic
JSX already compiled. Imports of `cordisx/react`, both JSX runtime subpaths,
React peers, and `cordisx/ui` resolve to generation-local Host modules backed by
one frozen runtime object; they do not embed another renderer. Dynamic React
components, their CSS, and static assets retain graph-relative lazy loading.

During `cordisx dev`, plugin source joins the Host's Vite ESM graph directly.
The same virtual imports resolve to the Host singleton. Refresh-compatible
component modules use the Host's Vite React plugin and React Fast Refresh.
Plugin entry, manifest, `apply`, and other non-refresh-boundary updates
invalidate the owning plugin module and replace its Cordis generation, which
unmounts the previous roots and contributions. The generated template separates
its named page component from the lifecycle entry so ordinary component edits
form a refresh boundary.

`defineReactPage` creates one Host React root inside the page body container.
It forwards the existing localized page context as component props but never
forwards the raw container, document, or Host controls. Abort, route close,
plugin stop, generation replacement, and runtime disposal all unmount the root.
Runtime disposal also removes Host React styles, theme projection, and the
shared global reference. Render failures remain inside a Host error boundary.

The Host still owns Manager routing, breadcrumbs, page headers, tabs, widths,
scroll ownership, theme, focus, diagnostics, and cleanup. React support does
not authorize a plugin to replace native Codex React trees or Manager chrome.
Schemastery configuration continues to use the Host-owned renderer; React is
for controlled plugin page bodies.

Plugins remain trusted local renderer code, not isolated or sandboxed code.

## Requirement ledger

| Requirement                                                             | Candidate state | Evidence required for the next state                                                                                                                                                                  |
| ----------------------------------------------------------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plugin imports React without installing React                           | verified        | generated package installs only `cordisx`, then passes typecheck/build/test/dry-run                                                                                                                   |
| JSX and Hooks execute on the Host React singleton                       | verified        | production renderer composition asserts strict React identity and interactive state update                                                                                                            |
| Plugin can reuse Host components without installing a component library | verified        | production renderer composition renders the `cordisx/ui` classes and interaction                                                                                                                      |
| Plugin-bundled React is rejected                                        | verified        | normal renderer bundle and immutable package artifact tests reject private React                                                                                                                      |
| React roots and effects clean up with page/runtime lifecycle            | verified        | integration test observes effect cleanup and removal of DOM/style/global state                                                                                                                        |
| Generated React plugin is the default scaffold                          | verified        | package contents plus a fresh project using only file-installed `cordisx` pass typecheck, Vite graph build, manifest test, and `dev:dry-run`                                                          |
| Production dynamic imports preserve lazy resources                      | verified        | installed graph requests no lazy chunk/CSS/asset at registration, loads them after the page trigger, and reuses the same-generation cache                                                             |
| Development React component is a Fast Refresh boundary                  | verified        | Vite transforms the generated component with Refresh registration, self-acceptance, and boundary validation; focused HMR tests deliver a component update without full reload                         |
| Entry and explicit Manager reload preserve plugin lifecycle ownership   | verified        | Vite invalidates only the selected local-development plugin and the runtime keeps install/enable/disable/uninstall gated by the package lifecycle                                                     |
| Real isolated Playground interaction                                    | verified        | isolated loopback Playground activated the generated plugin, navigated its page-v3 body, clicked `0` to `1`, retained one root/style, logged no error, then removed its tab, port, and temporary Home |
