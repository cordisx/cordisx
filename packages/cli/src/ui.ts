import type { SchemaFormOptionsV1 } from '@cordisx/protocol/schema-form/v1'
import type { BrandIconV1 } from '@cordisx/protocol/brand-icon/v1'
import type { DialogChromeV1, DialogHandleV1, DialogMountV1, DialogResultV1, DialogsV1 } from './dialog-contracts.js'
import type * as React from 'react'
import type { AgentAvatarRef } from '@cordisx/protocol/agent-avatar/v1'
import type { ManagerCollectionIdentityVisualV2 } from '@cordisx/protocol/manager-collection/v2'
import type { CordisXConfigFormIcon } from './contracts.js'

export interface ButtonProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'color'> {
  readonly variant?: 'primary' | 'secondary' | 'danger' | 'ghost'
  readonly size?: 'small' | 'medium'
  /** Compact Host toolbar action. Supply an icon, accessible name and tooltip. */
  readonly presentation?: 'icon'
}

export interface ActionGroupProps {
  readonly children?: React.ReactNode
  readonly className?: string
  readonly role?: 'toolbar'
  readonly label?: string
}

export interface IconButtonProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'children'> {
  readonly icon: React.ReactNode
  readonly label: string
  readonly description?: string
  readonly active?: boolean
  readonly tone?: 'default' | 'danger'
  readonly size?: 'small' | 'medium'
  readonly statusDot?: 'connected' | 'idle' | 'warning'
  readonly ref?: React.Ref<HTMLButtonElement>
}

export interface InputProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'size' | 'prefix' | 'onChange'> {
  readonly size?: 'small' | 'medium'
  readonly prefix?: React.ReactNode
  readonly suffix?: React.ReactNode
  readonly onChange?: (value: string, event: React.ChangeEvent<HTMLInputElement>) => void
  readonly ref?: React.Ref<HTMLInputElement>
}

export interface TextareaProps extends Omit<React.TextareaHTMLAttributes<HTMLTextAreaElement>, 'onChange'> {
  readonly size?: 'small' | 'medium'
  readonly onChange?: (value: string, event: React.ChangeEvent<HTMLTextAreaElement>) => void
  readonly ref?: React.Ref<HTMLTextAreaElement>
}

export interface SwitchProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'onChange'> {
  readonly checked: boolean
  readonly onChange: (checked: boolean) => void
  readonly size?: 'small' | 'medium'
}
/** Host-rendered normalized identity artwork and platform badge, using the public v2 display contract. */
export interface IdentityVisualProps extends Omit<ManagerCollectionIdentityVisualV2, 'kind'> {
  readonly size?: 32 | 40
}

export type BrandIconKind = 'runtime' | 'provider' | 'model'

/** Host-resolved brand mark for verified runtimes, model providers, and models, with neutral fallback. */
export interface BrandIconProps extends Omit<React.HTMLAttributes<HTMLSpanElement>, 'children'> {
  readonly kind: BrandIconKind
  readonly id?: string
  readonly label?: string
  readonly icon?: BrandIconV1
  readonly size?: 14 | 16 | 18 | 20
}

export interface StackProps extends React.HTMLAttributes<HTMLDivElement> {
  /** Fill the Manager body seat; children explicitly own their scrolling. */
  readonly fill?: boolean
  readonly direction?: 'row' | 'column'
  readonly gap?: number | 'small' | 'medium' | 'large'
  readonly align?: React.CSSProperties['alignItems']
  readonly justify?: React.CSSProperties['justifyContent']
  readonly wrap?: boolean
}

export interface CardProps extends React.HTMLAttributes<HTMLElement> {
  readonly as?: 'article' | 'section' | 'div'
}

export interface TextProps extends React.HTMLAttributes<HTMLElement> {
  readonly as?: 'p' | 'span' | 'div'
  readonly tone?: 'default' | 'muted' | 'danger'
}

export interface HeadingProps extends React.HTMLAttributes<HTMLHeadingElement> {
  readonly level?: 2 | 3 | 4 | 5 | 6
}

export interface EmptyStateProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'title'> {
  readonly title: React.ReactNode
  readonly description?: React.ReactNode
  readonly action?: React.ReactNode
}

export type LoadingStateVariant = 'fullscreen' | 'page' | 'panel' | 'inline'
export type LoadingStateSize = 'sm' | 'md' | 'lg'

export interface LoadingStateProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'children'> {
  readonly variant?: LoadingStateVariant
  readonly size?: LoadingStateSize
  readonly label?: React.ReactNode
  readonly description?: React.ReactNode
  readonly delayed?: boolean
}

export interface StatusBadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  readonly tone?: 'neutral' | 'info' | 'success' | 'warning' | 'danger'
}

export interface FieldListItem {
  readonly id: string
  readonly label: React.ReactNode
  readonly value: React.ReactNode
  readonly description?: React.ReactNode
}

export interface FieldListProps extends Omit<React.HTMLAttributes<HTMLDListElement>, 'children'> {
  readonly items: readonly FieldListItem[]
  readonly density?: 'default' | 'compact'
  readonly columns?: 1 | 2
}

export interface DisclosureProps
  extends Omit<React.DetailsHTMLAttributes<HTMLDetailsElement>, 'children' | 'defaultOpen' | 'onToggle' | 'open'>
{
  readonly summary: React.ReactNode
  readonly children?: React.ReactNode
  /** Controlled open state. Omit to use native uncontrolled disclosure behavior. */
  readonly open?: boolean
  /** Initial state for an uncontrolled disclosure. Ignored when `open` is provided. */
  readonly defaultOpen?: boolean
  readonly onToggle?: (open: boolean) => void
  readonly tone?: 'neutral' | 'warning' | 'danger'
}

export type IconName =
  | CordisXConfigFormIcon
  /** Host surface tokens use the same registered icon renderer as structured Manager chrome. */
  | `host:${string}`
  | 'search'
  | 'create'
  | 'success'
  | 'folder'
  | 'folder-open'
  | 'file'
  | 'role'
  | 'session'
  | 'relationship'
  | 'fit'
  | 'reset'
  | 'account'
  | 'refresh'
  | 'logout'
  | 'runtime'
  | 'readiness'
  | 'health'

export interface IconProps extends React.HTMLAttributes<HTMLSpanElement> {
  readonly name: IconName
}

export interface HorizontalSplitPaneProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'children'> {
  readonly left: React.ReactNode
  readonly right: React.ReactNode
  readonly initialLeftSize: number
  readonly minLeftSize: number
  readonly maxLeftSize?: number
  readonly separatorLabel: string
}

export type WorkspaceColumnsPane = 'middle' | 'main'

export interface WorkspaceColumnsProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'children'> {
  /** Optional middle column content. Omit (or pass null/false) for a single-column workspace. */
  readonly middle?: React.ReactNode
  /** Primary workspace body or detail content. */
  readonly main: React.ReactNode
  /** Accessible label for the middle column region. */
  readonly middleLabel?: string
  /** Accessible label for the primary column region. */
  readonly mainLabel?: string
  /** Accessible label for the resizable column separator. */
  readonly separatorLabel?: string
  readonly initialMiddleSize?: number
  readonly minMiddleSize?: number
  readonly maxMiddleSize?: number
  /** Container width threshold (px) below which the layout switches to single-pane narrow mode. */
  readonly narrowBreakpoint?: number
  /** Controlled active pane when in narrow mode. */
  readonly narrowView?: WorkspaceColumnsPane
  /** Initial active pane when uncontrolled in narrow mode. Defaults to 'main'. */
  readonly defaultNarrowView?: WorkspaceColumnsPane
  readonly onNarrowViewChange?: (view: WorkspaceColumnsPane) => void
  readonly onNarrowModeChange?: (narrow: boolean) => void
  /** Optional Host-rendered back action label when showing the main pane in narrow mode. */
  readonly narrowBackLabel?: string
  /** Allow collapsing the middle column in wide mode while preserving its mounted state. */
  readonly middleCollapsible?: boolean
  /** Controlled collapsed state for the middle column in wide mode. */
  readonly middleCollapsed?: boolean
  /** Initial collapsed state when uncontrolled. */
  readonly defaultMiddleCollapsed?: boolean
  readonly onMiddleCollapsedChange?: (collapsed: boolean) => void
  /** Accessible label for the collapse button in the Host middle-column header. */
  readonly collapseMiddleLabel?: string
  /** Accessible label for expanding the middle column. */
  readonly expandMiddleLabel?: string
}

export interface HoverCardProps extends
  Omit<
    React.HTMLAttributes<HTMLElement>,
    | 'children'
    | 'content'
    | 'onBlur'
    | 'onClick'
    | 'onFocus'
    | 'onKeyDown'
    | 'onPointerDown'
    | 'onPointerEnter'
    | 'onPointerLeave'
  >
{
  readonly trigger: React.ReactElement
  readonly content: React.ReactNode
  readonly placement?: 'top' | 'bottom'
}

export type PopoverPlacement = 'top' | 'bottom'
export type PopoverAlign = 'start' | 'end'
export type PopoverRole = 'menu' | 'listbox' | 'dialog'

export interface PopoverProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly trigger: React.ReactElement
  readonly content: React.ReactNode
  readonly placement?: PopoverPlacement
  readonly align?: PopoverAlign
  readonly role?: PopoverRole
  readonly 'aria-label'?: string
  readonly className?: string
  readonly style?: React.CSSProperties
}

export interface SearchableMenuItem {
  readonly id: string
  readonly label: string
  /** Optional additional search terms (for example providerId or modelId). */
  readonly searchText?: readonly string[]
  /** Optional leading icon or visual rendered in the fixed icon column. */
  readonly leading?: React.ReactNode
  readonly description?: string
  readonly title?: string
  readonly 'aria-label'?: string
  readonly selected?: boolean
  readonly disabled?: boolean
}

/** Public Host-owned searchable selector menu matching the Codex provider menu layout. */
export interface SearchableMenuProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly trigger: React.ReactElement
  readonly items: readonly SearchableMenuItem[]
  readonly onSelect: (id: string) => void
  readonly 'aria-label': string
  readonly placement?: PopoverPlacement
  readonly align?: PopoverAlign
  readonly className?: string
  readonly header?: React.ReactNode
  readonly footer?: React.ReactNode
  readonly searchable?: 'always' | 'auto' | 'never'
  readonly searchThreshold?: number
  readonly searchPlaceholder?: string
  readonly searchLabel?: string
  readonly clearSearchLabel?: string
  readonly emptyLabel?: string
  readonly noMatchesLabel?: string
  readonly locale?: string
}

export interface SelectOption {
  readonly value: string
  readonly label: string
  readonly prefixIcon?: React.ReactNode
}

export interface SelectProps {
  readonly className?: string
  readonly 'aria-label'?: string
  readonly title?: string
  readonly placeholder?: string
  readonly value: string
  readonly options: readonly SelectOption[]
  readonly prefixIcon?: React.ReactNode
  readonly density?: 'default' | 'compact'
  readonly portal?: boolean
  readonly disabled?: boolean
  readonly onChange: (value: string) => void
  readonly 'data-select-id'?: string
}

export interface PanZoomCanvasHandle {
  getScale(): number
  fitToView(): void
  reset(): void
}

export interface PanZoomCanvasControls {
  readonly fitLabel: string
  readonly resetLabel: string
  readonly disabled?: boolean
  readonly onFit?: () => void
  readonly onReset?: () => void
}

export interface PanZoomCanvasProps extends
  Omit<
    React.HTMLAttributes<HTMLDivElement>,
    | 'children'
    | 'onChange'
    | 'onClickCapture'
    | 'onDragStart'
    | 'onKeyDown'
    | 'onPointerCancel'
    | 'onPointerDown'
    | 'onPointerMove'
    | 'onPointerUp'
    | 'onWheel'
  >
{
  readonly children: React.ReactNode
  readonly 'aria-label': string
  /** Establish a full-height Host page seat for canvas-style pages. */
  readonly fill?: boolean
  readonly minScale?: number
  readonly maxScale?: number
  readonly initialScale?: number
  readonly controls?: PanZoomCanvasControls
  readonly controllerRef?: React.Ref<PanZoomCanvasHandle>
  readonly onScaleChange?: (scale: number) => void
}

export type SearchFieldVariant = 'ghost' | 'filled' | 'bar' | 'outlined'
export type SearchFieldSize = 'default' | 'compact'

export interface SearchFieldProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'size' | 'type' | 'value'>
{
  readonly value: string
  readonly onChange: (value: string) => void
  /** Visual surface style: `'ghost'` (toolbars), `'filled'` (sidebars/cards), `'outlined'` (bordered), or `'bar'` (flush header search bar). */
  readonly variant?: SearchFieldVariant
  /** Control density: `'default'` (36px) or `'compact'` (32px). */
  readonly size?: SearchFieldSize
  /** Opt into a Host-owned clear action that calls onChange('') and focuses the input. */
  readonly clearable?: boolean
  /** Accessible name for the clear action; defaults to "Clear search". */
  readonly clearLabel?: string
  readonly inputRef?: React.Ref<HTMLInputElement>
}

export interface SidebarSearchBarProps {
  readonly open: boolean
  readonly onOpenChange?: (open: boolean) => void
  readonly value: string
  readonly onChange: (value: string) => void
  readonly placeholder?: string
  readonly 'aria-label'?: string
  readonly clearLabel?: string
  readonly className?: string
  readonly autoFocus?: boolean
  readonly disabled?: boolean
  readonly restoreFocusRef?: React.RefObject<HTMLElement | null>
  readonly onKeyDown?: React.KeyboardEventHandler<HTMLInputElement>
  readonly id?: string
}

export interface NavTreeProps extends React.HTMLAttributes<HTMLDivElement> {
  readonly children?: React.ReactNode
}

export interface NavTreeGroupProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'id'> {
  readonly id: string
  readonly label: React.ReactNode
  readonly icon?: React.ReactNode
  readonly expanded: boolean
  readonly onExpandedChange: (expanded: boolean) => void
  readonly active?: boolean
  readonly actions?: React.ReactNode
  readonly toggleLabel?: string
  readonly children?: React.ReactNode
}

export interface NavTreeItemProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'onSelect'> {
  readonly label: React.ReactNode
  readonly icon?: React.ReactNode
  readonly active?: boolean
  readonly trailing?: React.ReactNode
  readonly onSelect?: () => void
}

export interface FilterToolbarProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'children'> {
  readonly 'aria-label': string
  readonly search: React.ReactElement
  readonly filters?: readonly React.ReactElement[]
  readonly actions?: React.ReactNode
}

export interface SelectionRailOption {
  readonly value: string
  readonly label: React.ReactNode
  readonly description?: React.ReactNode
  readonly disabled?: boolean
  readonly controls?: string
}

export interface SelectionRailProps {
  readonly className?: string
  readonly 'aria-label': string
  readonly value: string
  readonly options: readonly SelectionRailOption[]
  readonly onChange: (value: string) => void
  readonly layout?: 'responsive' | 'vertical' | 'horizontal'
}

export interface ReasoningSliderOption {
  readonly value: string
  readonly label: string
}

/** Public Host-owned Codex reasoning effort slider. */
export interface ReasoningSliderProps {
  readonly className?: string
  readonly 'aria-label': string
  readonly options: readonly ReasoningSliderOption[]
  readonly value: string
  readonly disabled?: boolean
  readonly pending?: boolean
  readonly fast?: boolean
  readonly onChange: (value: string) => void | Promise<void>
}

export type SessionExecutionPolicyObservationRecoveryState =
  | 'idle'
  | 'pending'
  | 'unconfirmed'
  | 'rejected'
  | 'unavailable'
  | 'failed'

/**
 * Optional observation-only recovery action shown ONLY inside the opened popover when a session
 * lacks a usable native policy observation and explicitly supports observation recovery.
 * Never authorizes permission writes or replaces the Host-owned confirmation dialog.
 */
export interface SessionExecutionPolicyObservationRecovery {
  readonly state?: SessionExecutionPolicyObservationRecoveryState
  readonly message?: string
  readonly disabled?: boolean
  readonly hostManaged?: true
  readonly onRecovered?: () => void | Promise<void>
  readonly onRequest?: () => void | Promise<void>
}

export type SessionExecutionPresetId = 'read-only' | 'ask' | 'approve-for-me' | 'full-access'

export interface RuntimeDefaultExecutionPolicy {
  readonly scope: 'read-only' | 'workspace-write' | 'full-access' | 'custom'
  readonly approval: 'untrusted' | 'on-request' | 'on-failure' | 'never' | 'custom'
  readonly reviewer?: 'user' | 'auto-review' | 'guardian'
  readonly networkAccess?: boolean
}

/** Public Host-owned trigger for reviewing an authorized session's observed execution & approval policy. */
export interface SessionExecutionPolicyControlProps {
  readonly className?: string
  readonly session?: Readonly<{ readonly providerId: string; readonly remoteSessionId: string }>
  readonly policy?: import('@cordisx/protocol/platform-execution-policy/v1').PlatformExecutionPolicyV1
  /** Runtime identifier (e.g. 'codex', 'claude-code', 'agy', 'aiden', 'dsh') for last-used & default resolution. */
  readonly runtimeId?: string
  /** Host-read runtime configured default execution policy (e.g. from config.toml / settings.json). */
  readonly defaultPolicy?: RuntimeDefaultExecutionPolicy
  /** Controlled unified Codex preset when editing a draft or non-observed session. */
  readonly selectedPreset?: SessionExecutionPresetId
  /** Invoked when the user selects a unified Codex preset (also persisted as last-used). */
  readonly onPresetChange?: (preset: SessionExecutionPresetId, policy: RuntimeDefaultExecutionPolicy) => void
  /** Hide preset selection buttons in the fallback popover when the surface is strictly read-only. */
  readonly readOnly?: boolean
  readonly locale?: string
  readonly disabled?: boolean
  readonly 'aria-label'?: string
  readonly observationRecovery?: SessionExecutionPolicyObservationRecovery
  /** Optional readback hook invoked after a Host-owned permission write succeeds. */
  readonly onPolicyUpdated?: () => void | Promise<void>
}

export interface MarkdownViewerProps {
  readonly source: string
  readonly className?: string
  readonly 'aria-label'?: string
}

/** UTF-16 selection offsets, matching textarea and browser selection APIs. */
export interface MarkdownEditorSelection {
  readonly start: number
  readonly end: number
}

export interface MarkdownEditorInlineReplacementRect {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

export interface MarkdownEditorInlineReplacement {
  /** Stable identifier for this inline pill (used in hover/click/remove callbacks). */
  readonly id?: string
  /** Inclusive start UTF-16 character offset in `value`. */
  readonly start: number
  /** Exclusive end UTF-16 character offset in `value`. */
  readonly end: number
  /** Visible pill text label (rendered cleanly inside the inline pill; truncated with ellipsis if needed). */
  readonly label: string
  /** Optional leading badge/glyph (e.g. '❝' or '@' or short icon text). */
  readonly prefix?: string
  /** Optional tooltip / accessible description. */
  readonly title?: string
  /** Semantic tone for pill styling. @default 'neutral' */
  readonly tone?: 'neutral' | 'accent' | 'quote'
  /** Editing behavior. @default 'atomic' */
  readonly interaction?: 'atomic' | 'mapped'
  /** Visual inline width override (e.g. '140px'); when omitted, Host computes an accurate width from label + padding (clamped e.g. 48px..240px) so the Shikitor slot fits the pill cleanly without clipping or excess whitespace! */
  readonly inlineSize?: string
  /** Visual block height override. @default '1.45em' */
  readonly blockSize?: string
  /** Whether clicking a small close affordance or invoking remove is supported. */
  readonly removable?: boolean
}

/** Imperative editing operations only; the Host-owned DOM remains private. */
export interface MarkdownEditorHandle {
  focus(options?: { readonly preventScroll?: boolean }): void
  getSelection(): MarkdownEditorSelection
  setSelection(start: number, end: number): void
}

export interface MarkdownEditorProps {
  readonly value: string
  readonly onValueChange: (value: string) => void
  readonly placeholder?: string
  readonly disabled?: boolean
  readonly maxLength?: number
  /** Minimum visible rows for auto-grow measurement. @default 1 */
  readonly minRows?: number
  /** Maximum height for auto-grow measurement (number in px or CSS length such as `'12rem'`). Defaults to 6 lines. */
  readonly maxHeight?: number | string
  /** Omit the outer focus ring when embedded inside a container that owns focus styling. */
  readonly embedded?: boolean
  readonly className?: string
  readonly style?: React.CSSProperties
  readonly 'aria-label': string
  readonly 'aria-describedby'?: string
  readonly 'aria-controls'?: string
  readonly 'aria-activedescendant'?: string
  readonly onKeyDown?: React.KeyboardEventHandler<HTMLTextAreaElement>
  readonly onCompositionStart?: React.CompositionEventHandler<HTMLTextAreaElement>
  readonly onCompositionEnd?: React.CompositionEventHandler<HTMLTextAreaElement>
  readonly onSelectionChange?: (selection: MarkdownEditorSelection) => void
  readonly inlineReplacements?: readonly MarkdownEditorInlineReplacement[]
  readonly onInlineReplacementHover?: (
    id: string | undefined,
    rect?: MarkdownEditorInlineReplacementRect,
  ) => void
  readonly onInlineReplacementClick?: (
    id: string,
    rect?: MarkdownEditorInlineReplacementRect,
  ) => void
  readonly onInlineReplacementRemove?: (id: string) => void
  readonly ref?: React.Ref<MarkdownEditorHandle>
}

export type MessageComposerSubmitShortcut = 'enter' | 'mod-enter' | (string & {})
export type MessageComposerLayout = 'stacked' | 'auto'

/** Shared Shikitor-backed chat composer primitive matching the native Conversations composer. */
export interface MessageComposerProps {
  /** Controlled draft text value. */
  readonly value: string
  /** Invoked whenever the draft text changes. */
  readonly onValueChange: (value: string) => void
  /** Invoked when the user submits via keyboard shortcut or the primary ↑ send button. */
  readonly onSubmit: () => void | Promise<void>
  /**
   * Composer layout mode.
   * - `'stacked'` (default): always renders the standard 2-row stacked card layout.
   * - `'auto'`: starts on a compact single-line horizontal row (`leadingActions | editor | trailingActions + send`)
   *   when single-line with no `topSlot`/`footerSlot`, and expands into the stacked multi-line layout
   *   without unmounting the editor when a newline is inserted, text wraps past 1 line, or `topSlot`/`footerSlot` appears.
   * @default 'stacked'
   */
  readonly layout?: MessageComposerLayout
  /** Placeholder copy displayed when the editor is empty. */
  readonly placeholder?: string
  /** Accessible label for the underlying Shikitor MarkdownEditor. @default 'Message' */
  readonly 'aria-label'?: string
  readonly 'aria-describedby'?: string
  readonly 'aria-controls'?: string
  readonly 'aria-activedescendant'?: string
  /** Disables text editing and submission. */
  readonly disabled?: boolean
  /** Shows a loading spinner on the submit button and disables editing/submission while in flight. */
  readonly submitting?: boolean
  /**
   * Explicitly override whether submission is disabled (e.g. allow sending attachments with empty text,
   * or block send when no target is selected). Defaults to `value.trim().length === 0`.
   * Note: `disabled` and `submitting` always disable submission.
   */
  readonly submitDisabled?: boolean
  /** Keyboard submit shortcut. `'enter'` submits on Enter and inserts newline on Shift+Enter; `'mod-enter'` submits on Cmd/Ctrl+Enter. @default 'enter' */
  readonly submitShortcut?: MessageComposerSubmitShortcut
  /** Accessible label for the primary ↑ send button. @default 'Send' */
  readonly submitLabel?: string
  /** Tooltip title for the primary ↑ send button. Defaults to `submitLabel`. */
  readonly submitTitle?: string
  /** Optional custom submit action element replacing the default circular ↑ send button. */
  readonly submitAction?: React.ReactNode
  /** Minimum visible rows for the Shikitor MarkdownEditor. @default 1 */
  readonly minRows?: number
  /** Maximum height for the Shikitor MarkdownEditor before vertical scrolling. @default '12rem' */
  readonly maxHeight?: number | string
  /** Maximum character length forwarded to the Shikitor MarkdownEditor. */
  readonly maxLength?: number
  /** Optional content rendered inside the card above the editor (e.g. reply-to quote strip or attachments). */
  readonly topSlot?: React.ReactNode
  /** Optional left-side controls in the bottom toolbar row (e.g. `+` menu, bot identity, model selector). */
  readonly leadingActions?: React.ReactNode
  /** Optional right-side controls rendered before the ↑ send button (e.g. permission badge, char counter). */
  readonly trailingActions?: React.ReactNode
  /** Optional subcard/footer rendered snugly below the composer card (e.g. workspace & runtime bar). */
  readonly footerSlot?: React.ReactNode
  /** Optional drag-active highlight state on the composer card. */
  readonly dragActive?: boolean
  /** Optional ref for imperative editor operations (`focus`, `getSelection`, `setSelection`). */
  readonly editorRef?: React.Ref<MarkdownEditorHandle>
  /** Optional keydown hook invoked before the composer's submit shortcut; call `event.preventDefault()` to intercept. */
  readonly onKeyDown?: React.KeyboardEventHandler<HTMLTextAreaElement>
  readonly onCompositionStart?: React.CompositionEventHandler<HTMLTextAreaElement>
  readonly onCompositionEnd?: React.CompositionEventHandler<HTMLTextAreaElement>
  readonly onSelectionChange?: (selection: MarkdownEditorSelection) => void
  readonly onPaste?: React.ClipboardEventHandler<HTMLDivElement>
  readonly onDragEnter?: React.DragEventHandler<HTMLDivElement>
  readonly onDragOver?: React.DragEventHandler<HTMLDivElement>
  readonly onDragLeave?: React.DragEventHandler<HTMLDivElement>
  readonly onDrop?: React.DragEventHandler<HTMLDivElement>
  /** Optional inline replacement pills forwarded to Shikitor `MarkdownEditor`. */
  readonly inlineReplacements?: readonly MarkdownEditorInlineReplacement[]
  readonly onInlineReplacementHover?: MarkdownEditorProps['onInlineReplacementHover']
  readonly onInlineReplacementClick?: MarkdownEditorProps['onInlineReplacementClick']
  readonly onInlineReplacementRemove?: MarkdownEditorProps['onInlineReplacementRemove']
  readonly className?: string
  readonly style?: React.CSSProperties
}

/** Presentation-only composer seat. It never accepts or exposes an attachment action. */
export interface AttachmentPlaceholderProps {
  readonly className?: string
  readonly 'aria-label'?: string
  readonly title?: string
  /** Bounded Host geometry; plugins cannot supply arbitrary dimensions. */
  readonly size?: 30 | 32
}

export interface AgentAvatarProps extends Omit<React.HTMLAttributes<HTMLSpanElement>, 'children'> {
  readonly participant: Readonly<{ readonly id: string; readonly name: string; readonly avatar?: AgentAvatarRef }>
  readonly fallback?: 'initials' | 'neutral'
}

function HostComponent<Props>(name: string): React.ComponentType<Props> {
  return function UnavailableHostComponent(props: Props): React.ReactElement {
    const runtime = (globalThis as unknown as {
      readonly __cordisxSharedReactRuntime?: {
        readonly React?: { readonly createElement: (type: unknown, props?: unknown) => React.ReactElement }
        readonly ui?: Readonly<Record<string, unknown>>
      }
    }).__cordisxSharedReactRuntime
    const Impl = runtime?.ui?.[name]
    if (typeof Impl === 'function' && typeof runtime?.React?.createElement === 'function') {
      return runtime.React.createElement(Impl, props)
    }
    throw new Error(`${name} is available only inside the CordisX renderer Host`)
  }
}

export const ActionGroup = HostComponent<ActionGroupProps>('ActionGroup')
export const Button = HostComponent<ButtonProps>('Button')
export const IconButton = HostComponent<IconButtonProps>('IconButton')
export const Input = HostComponent<InputProps>('Input')
export const Switch = HostComponent<SwitchProps>('Switch')
export const Textarea = HostComponent<TextareaProps>('Textarea')
export const Card = HostComponent<CardProps>('Card')
export const EmptyState = HostComponent<EmptyStateProps>('EmptyState')
export const LoadingState = HostComponent<LoadingStateProps>('LoadingState')
export const StatusBadge = HostComponent<StatusBadgeProps>('StatusBadge')
export const FieldList = HostComponent<FieldListProps>('FieldList')
export const Disclosure = HostComponent<DisclosureProps>('Disclosure')
export const Heading = HostComponent<HeadingProps>('Heading')
export const Icon = HostComponent<IconProps>('Icon')
export const BrandIcon = HostComponent<BrandIconProps>('BrandIcon')
export type {
  SplitWorkbenchBranchNode,
  SplitWorkbenchDirection,
  SplitWorkbenchDragHandleProps,
  SplitWorkbenchDropZone,
  SplitWorkbenchExternalDrag,
  SplitWorkbenchLabels,
  SplitWorkbenchLayout,
  SplitWorkbenchLeafNode,
  SplitWorkbenchNode,
  SplitWorkbenchPaneRenderProps,
  SplitWorkbenchProps,
} from './split-workbench-types.js'
import type { SplitWorkbenchProps } from './split-workbench-types.js'
export {
  closeWorkbenchPane,
  computeDropZoneInRect,
  createSinglePaneLayout,
  equalizeWorkbenchBranch,
  findLeafById,
  findLeafByItemKey,
  focusWorkbenchPane,
  getWorkbenchFocusedItemKey,
  getWorkbenchOpenItemKeys,
  listWorkbenchLeaves,
  moveOrSwapWorkbenchPane,
  replaceWorkbenchPaneItem,
  resizeWorkbenchBranch,
  sanitizeWorkbenchLayout,
  splitWorkbenchPane,
  toggleMaximizeWorkbenchPane,
} from './renderer/host-ui/split-workbench-model.js'

export const HorizontalSplitPane = HostComponent<HorizontalSplitPaneProps>('HorizontalSplitPane')
export const WorkspaceColumns = HostComponent<WorkspaceColumnsProps>('WorkspaceColumns')
export const SplitWorkbench = HostComponent<SplitWorkbenchProps>('SplitWorkbench')
export const HoverCard = HostComponent<HoverCardProps>('HoverCard')
export const Popover = HostComponent<PopoverProps>('Popover')
export const SearchableMenu = HostComponent<SearchableMenuProps>('SearchableMenu')
export const PanZoomCanvas = HostComponent<PanZoomCanvasProps>('PanZoomCanvas')
export const FilterToolbar = HostComponent<FilterToolbarProps>('FilterToolbar')
export const SearchField = HostComponent<SearchFieldProps>('SearchField')
export const SidebarSearchBar = HostComponent<SidebarSearchBarProps>('SidebarSearchBar')
export const NavTree = HostComponent<NavTreeProps>('NavTree')
export const NavTreeGroup = HostComponent<NavTreeGroupProps>('NavTreeGroup')
export const NavTreeItem = HostComponent<NavTreeItemProps>('NavTreeItem')
export const IdentityVisual = HostComponent<IdentityVisualProps>('IdentityVisual')
export const Select = HostComponent<SelectProps>('Select')
export const SelectionRail = HostComponent<SelectionRailProps>('SelectionRail')
export const ReasoningSlider = HostComponent<ReasoningSliderProps>('ReasoningSlider')
export const SessionExecutionPolicyControl = HostComponent<SessionExecutionPolicyControlProps>(
  'SessionExecutionPolicyControl',
)
export const MarkdownEditor = HostComponent<MarkdownEditorProps>('MarkdownEditor')
export const MarkdownViewer = HostComponent<MarkdownViewerProps>('MarkdownViewer')
export const MessageComposer = HostComponent<MessageComposerProps>('MessageComposer')
export const AttachmentPlaceholder = HostComponent<AttachmentPlaceholderProps>('AttachmentPlaceholder')
export const AgentAvatar = HostComponent<AgentAvatarProps>('AgentAvatar')
export const Stack = HostComponent<StackProps>('Stack')
export const Text = HostComponent<TextProps>('Text')

export type HostDialogCloseReason = 'escape' | 'backdrop'

export interface HostDialogProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'children' | 'title'> {
  readonly open: boolean
  readonly title: React.ReactNode
  readonly description?: React.ReactNode
  readonly children?: React.ReactNode
  readonly actions?: React.ReactNode
  readonly tone?: 'neutral' | 'danger'
  readonly width?: 'small' | 'medium'
  readonly initialFocusRef?: React.RefObject<HTMLElement | null>
  readonly returnFocusRef?: React.RefObject<HTMLElement | null>
  readonly closeOnBackdrop?: boolean
  readonly onClose: (reason: HostDialogCloseReason) => void
}

/** Chrome accepts only structured descriptors; JSX is confined to the body seat. */
export interface ManagedDialogProps extends DialogChromeV1 {
  readonly service?: DialogsV1
  readonly kind?: string
  readonly open: boolean
  readonly onOpenChange: (open: boolean, result: DialogResultV1) => void
  readonly children: React.ReactNode
}
export type DialogProps = ManagedDialogProps | HostDialogProps
export interface DialogProviderProps {
  readonly service: DialogsV1
  readonly children: React.ReactNode
}
export interface DialogViewProps {
  readonly props: Readonly<Record<string, unknown>>
  readonly dialog: DialogHandleV1
  readonly signal: AbortSignal
}
export const Dialog = HostComponent<DialogProps>('Dialog')
export const DialogProvider = HostComponent<DialogProviderProps>('DialogProvider')
export function defineDialog(_component: React.ComponentType<DialogViewProps>): DialogMountV1 {
  throw new Error('defineDialog is available only inside the CordisX renderer Host')
}

export function useDialog(): DialogHandleV1 {
  throw new Error('useDialog is available only inside a CordisX dialog body')
}

export type {
  ResourceViewerAction,
  ResourceViewerCloseReason,
  ResourceViewerController,
  ResourceViewerCustomItem,
  ResourceViewerImageItem,
  ResourceViewerItem,
  ResourceViewerLabels,
  ResourceViewerOpenOptions,
  ResourceViewerProps,
  ResourceViewerProviderProps,
} from './ui-resource-viewer.js'
export const ResourceViewer = HostComponent<import('./ui-resource-viewer.js').ResourceViewerProps>('ResourceViewer')
export const ResourceViewerProvider = HostComponent<import('./ui-resource-viewer.js').ResourceViewerProviderProps>(
  'ResourceViewerProvider',
)
export function useResourceViewer(): import('./ui-resource-viewer.js').ResourceViewerController {
  throw new Error('useResourceViewer is available only inside the CordisX renderer Host')
}

export type { SchemaFormOptionsV1, SchemaFormSnapshotV1 } from '@cordisx/protocol/schema-form/v1'

export interface SchemaFormFieldOptionV1 {
  readonly value: string | number | boolean
  readonly label: string
  readonly description?: string
  readonly disabled?: boolean
  /** Optional semantic leading icon rendered to the left of the option label (e.g. 'host:user', 'host:globe', 'host:sun'). */
  readonly icon?: IconName | string
}

export interface SchemaFormFieldGroupBadgeV1 {
  readonly label: string
  readonly tone?: 'success' | 'neutral' | 'warning' | 'danger'
}

export interface SchemaFormFieldGroupV1 {
  readonly id: string
  readonly title?: string
  readonly description?: string
  readonly badge?: SchemaFormFieldGroupBadgeV1
  /** @deprecated Ignored in standard form rows; icons are reserved for navigation, headers, badges, and actions. */
  readonly icon?: CordisXConfigFormIcon
}

export interface SchemaFormVisibilityRuleV1 {
  readonly field: string
  readonly equals?: unknown
  readonly notEquals?: unknown
  readonly in?: readonly (string | number | boolean)[]
  readonly truthy?: boolean
}

export type SchemaFormFieldVisibilityV1 = SchemaFormVisibilityRuleV1

export type SchemaFormVisibleWhenV1 =
  | SchemaFormVisibilityRuleV1
  | ((values: Readonly<Record<string, unknown>>) => boolean)

export interface SchemaFormFieldBadgeV1 {
  readonly label: string
  readonly tone?: 'neutral' | 'accent' | 'warning' | 'danger'
}

export interface SchemaFormCustomControlContextV1 {
  readonly value: unknown
  readonly disabled: boolean
  readonly onChange: (next: unknown) => void
}

export interface SchemaFormShortcutOptionsV1 {
  readonly shortcutId?: string
  readonly platform?: import('./shortcuts.js').ShortcutPlatform
  readonly allowedPresets?: readonly string[]
  readonly restrictToPresets?: boolean
  readonly allowEmpty?: boolean
  readonly customized?: boolean
  readonly conflictLabels?: readonly string[]
  readonly editing?: boolean
  readonly onEditingChange?: (editing: boolean) => void
  readonly editingMode?: 'edit' | 'add'
  readonly onEditingModeChange?: (mode: 'edit' | 'add') => void
  readonly onReset?: () => void
}

export interface SchemaFormFieldV1 {
  readonly key: string
  readonly type: 'boolean' | 'string' | 'number' | 'integer' | 'enum' | 'select' | 'radio' | 'shortcut' | 'custom'
  readonly label: string
  readonly description?: string
  readonly placeholder?: string
  readonly required?: boolean
  readonly disabled?: boolean
  readonly readOnly?: boolean
  readonly copyable?: boolean
  readonly secret?: boolean
  readonly role?: string
  readonly defaultValue?: unknown
  readonly min?: number
  readonly max?: number
  readonly step?: number
  readonly options?: readonly SchemaFormFieldOptionV1[]
  /** Options for first-class `type: 'shortcut'` fields rendered by Host `ShortcutRecorder`. */
  readonly shortcut?: SchemaFormShortcutOptionsV1
  /** Declarative or callback conditional visibility evaluated against current form values. */
  readonly visibleWhen?: SchemaFormVisibleWhenV1
  /** Optional semantic icon rendered on the left of the field label when meaningful. */
  readonly icon?: CordisXConfigFormIcon | `host:${string}`
  readonly group?: SchemaFormFieldGroupV1
}

export interface SchemaFormActionPropsV1 {
  readonly baseline?: Readonly<Record<string, unknown>>
  readonly onSubmit?: (
    snapshot: import('@cordisx/protocol/schema-form/v1').SchemaFormSnapshotV1,
  ) => void | Promise<void>
  readonly onReset?: () => void
  readonly saving?: boolean
  /** When true, renders the explicit Reset / Save confirmation footer bar instead of real-time auto-save. */
  readonly confirmActions?: boolean
  /** Debounce delay (ms) before auto-saving continuous text/number edits. Defaults to 550ms. */
  readonly autoSaveDebounceMs?: number
  readonly hideFooter?: boolean
  readonly submitLabel?: string
  readonly resetLabel?: string
  readonly statusMessage?: string
  readonly dirty?: boolean
  /** Optional header actions rendered on the right of each matching section heading (e.g. LayeredScopeSwitch, Reset button). */
  readonly renderGroupHeaderActions?: Readonly<Record<string, React.ReactNode>>
  /** Optional leading banner rendered inside `.cxf-form-grid` right above a group's field rows (e.g. live preview strip). */
  readonly renderGroupLead?: Readonly<Record<string, React.ReactNode>>
  /** Optional inline metadata pills rendered right beside matching field labels (e.g. '个人覆盖', '平台已锁定'). */
  readonly fieldBadges?: Readonly<Record<string, readonly SchemaFormFieldBadgeV1[]>>
  /** Optional compact inline action rendered right after matching field labels/badges (e.g. single-field reset IconButton). */
  readonly fieldLabelActions?: Readonly<Record<string, React.ReactNode>>
  /** Optional compact inline trailer rendered right beside matching field widgets in `.cxf-control-seat` (e.g. Lock Switch). */
  readonly fieldControlTrailers?: Readonly<Record<string, React.ReactNode>>
  /** Custom field widget renderers for `type: 'custom'` fields or specific field paths inside the unified `.cxf-item` geometry. */
  readonly renderFieldControls?: Readonly<
    Record<string, (context: SchemaFormCustomControlContextV1) => React.ReactNode>
  >
}

export interface DeclarativeSchemaFormOptionsV1 extends SchemaFormActionPropsV1 {
  readonly identity: string
  readonly schema?: undefined
  readonly fields: readonly SchemaFormFieldV1[]
  readonly value: Readonly<Record<string, unknown>>
  readonly disabled?: boolean
  readonly locale?: string
  readonly onChange: (snapshot: import('@cordisx/protocol/schema-form/v1').SchemaFormSnapshotV1) => void
  readonly onValidationChange?: (snapshot: import('@cordisx/protocol/schema-form/v1').SchemaFormSnapshotV1) => void
}

export type SchemaFormProps =
  | (SchemaFormOptionsV1 & SchemaFormActionPropsV1 & { readonly fields?: undefined })
  | DeclarativeSchemaFormOptionsV1

export type SchemaFormComponentType = React.ComponentType<SchemaFormProps> & {
  readonly supportsDeclarativeFields?: true
}

export const SchemaForm: SchemaFormComponentType = HostComponent<SchemaFormProps>('SchemaForm')

export * from './ui-shortcuts.js'
