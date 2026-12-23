import type { HostSchemaFormOptions, SchemaForm as SchemaFormComponent } from './host-ui/SchemaForm.js'
import { defineDialog, Dialog, DialogProvider, useDialog } from './dialogs/react.js'
import { defineReactVisual } from '../react.js'
import * as React from 'react'
import type { AgentAvatarRef } from '@cordisx/protocol/agent-avatar/v1'
import * as ReactDOM from 'react-dom'
import * as ReactDOMClient from 'react-dom/client'
import { createRoot, type Root } from 'react-dom/client'
import * as jsxRuntime from 'react/jsx-runtime'
import * as jsxDevRuntime from 'react/jsx-dev-runtime'
import type {
  CordisXConfigFormIcon,
  CordisXMessageDefinition,
  CordisXMessageSchema,
  CordisXPageMount,
  CordisXPageMountContext,
  CordisXReactPageComponent,
} from '../contracts.js'
import { type PageRouteSnapshot, registerReactPageRouteUpdates } from './react-page-route-updates.js'
import { HostThemeProjection } from './host-theme.js'
import { ActionGroup } from './host-ui/ActionGroup.js'
import { IconButton, Input, Switch, Textarea } from './host-ui/PublicFormControls.js'
import publicFormControlsCss from './host-ui/public-form-controls.css?inline'
import { HorizontalSplitPane } from './host-ui/HorizontalSplitPane.js'
import { WorkspaceColumns } from './host-ui/WorkspaceColumns.js'
import { SplitWorkbench } from './host-ui/SplitWorkbench.js'
import splitWorkbenchCss from './host-ui/split-workbench.css?inline'
import { HoverCard } from './host-ui/HoverCard.js'
import { Popover } from './host-ui/Popover.js'
import { PublicSearchableMenu } from './host-ui/SearchableMenu.js'
import searchableMenuCss from './host-ui/searchable-menu.css?inline'
import { PanZoomCanvas } from './host-ui/PanZoomCanvas.js'
import { ResourceViewer, ResourceViewerProvider, useResourceViewer } from './host-ui/ResourceViewer.js'
import resourceViewerCss from './host-ui/resource-viewer.css?inline'
import {
  FilterToolbar,
  NavTree,
  NavTreeGroup,
  NavTreeItem,
  SearchField,
  SidebarSearchBar,
} from './host-ui/PublicFilterToolbar.js'
import searchCss from './host-ui/search.css?inline'
import sidebarSearchBarCss from './host-ui/sidebar-search-bar.css?inline'
import navTreeCss from './host-ui/nav-tree.css?inline'
import actionGroupCss from './host-ui/action-group.css?inline'
import identityCss from './host-ui/account-identity.css?inline'
import brandLoaderCss from './host-ui/brand-loader.css?inline'
import { LoadingState } from './host-ui/BrandLoader.js'
import { IdentityVisual } from './host-ui/PublicIdentityVisual.js'
import { LazyPublicMarkdownEditor } from './host-ui/LazyMarkdownEditor.js'
import { MessageComposer } from './host-ui/MessageComposer.js'
import messageComposerCss from './host-ui/message-composer.css?inline'
import type { PublicMarkdownEditor as PublicMarkdownEditorComponent } from './host-ui/PublicMarkdownEditor.js'
import type {
  PublicMarkdownViewer as PublicMarkdownViewerComponent,
  PublicMarkdownViewerProps,
} from './host-ui/PublicMarkdownViewer.js'
import { PublicSelectionRail } from './host-ui/PublicSelectionRail.js'
import { PUBLIC_REASONING_SLIDER_STYLES, PublicReasoningSlider } from './host-ui/PublicReasoningSlider.js'
import {
  SESSION_EXECUTION_POLICY_CONTROL_STYLES,
  SessionExecutionPolicyControl,
} from './host-ui/SessionExecutionPolicyControl.js'
import { HostAgentAvatar } from './host-ui/avatar/AgentAvatar.js'
import { HOST_DIALOG_STYLES } from './host-ui/HostDialog.js'
import { HostIcon } from './host-ui/HostIcon.js'
import type { PublicBrandIcon as PublicBrandIconComponent } from './host-ui/PublicBrandIcon.js'
import { Disclosure, FieldList, PUBLIC_INFORMATION_STYLES, StatusBadge } from './host-ui/PublicInformation.js'
import type { BrandIconProps, DisclosureProps, FieldListProps, StatusBadgeProps } from '../ui.js'

declare const __CORDISX_STANDALONE_EXTERNAL_STYLES__: boolean | undefined

type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'ghost'
type StackDirection = 'row' | 'column'

interface ButtonProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'color'> {
  readonly variant?: ButtonVariant
  readonly size?: 'small' | 'medium'
  readonly presentation?: 'icon'
}

interface StackProps extends React.HTMLAttributes<HTMLDivElement> {
  readonly fill?: boolean
  readonly direction?: StackDirection
  readonly gap?: number | 'small' | 'medium' | 'large'
  readonly align?: React.CSSProperties['alignItems']
  readonly justify?: React.CSSProperties['justifyContent']
  readonly wrap?: boolean
}

interface CardProps extends React.HTMLAttributes<HTMLElement> {
  readonly as?: 'article' | 'section' | 'div'
}

interface TextProps extends React.HTMLAttributes<HTMLElement> {
  readonly as?: 'p' | 'span' | 'div'
  readonly tone?: 'default' | 'muted' | 'danger'
}

interface HeadingProps extends React.HTMLAttributes<HTMLHeadingElement> {
  readonly level?: 2 | 3 | 4 | 5 | 6
}

interface EmptyStateProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'title'> {
  readonly title: React.ReactNode
  readonly description?: React.ReactNode
  readonly action?: React.ReactNode
}

type IconName =
  | CordisXConfigFormIcon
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

interface IconProps extends React.HTMLAttributes<HTMLSpanElement> {
  readonly name: IconName
}

interface SelectOption {
  readonly value: string
  readonly label: string
  readonly prefixIcon?: React.ReactNode
}

interface SelectProps {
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

interface AttachmentPlaceholderProps {
  readonly className?: string
  readonly 'aria-label'?: string
  readonly title?: string
  readonly size?: 30 | 32
}

interface AgentAvatarProps extends Omit<React.HTMLAttributes<HTMLSpanElement>, 'children'> {
  readonly participant: Readonly<{ readonly id: string; readonly name: string; readonly avatar?: AgentAvatarRef }>
  readonly fallback?: 'initials' | 'neutral'
}

export const SHARED_REACT_STYLES = typeof __CORDISX_STANDALONE_EXTERNAL_STYLES__ !== 'undefined'
    && __CORDISX_STANDALONE_EXTERNAL_STYLES__
  ? ''
  : `${searchCss}
${sidebarSearchBarCss}
${navTreeCss}
${actionGroupCss}
${identityCss}
${brandLoaderCss}
${resourceViewerCss}
.cxr-ui-identity-visual{display:inline-flex;width:40px;height:40px;flex:0 0 40px}
.cxr-ui-identity-visual[data-size="32"]{width:32px;height:32px;flex-basis:32px}
.cxr-ui-filter-toolbar__filters{display:flex;min-width:0;align-items:center;gap:6px}

.cxr-react-root{box-sizing:border-box;min-height:100%;padding:16px;color:var(--cx-text);font:14px/1.5 ui-sans-serif,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
.cxr-react-root[data-cordisx-page-content-inset="none"]{padding:0}
.cxr-react-root[data-cordisx-page-chrome-policy="agent-conversation"]{padding:0}
[data-cordisx-page-chrome-policy="body-only"]>.cxr-react-root{height:100%;min-height:0;padding:0;overflow:hidden}
.cxr-react-root:has(.cxr-ui-pan-zoom-canvas[data-fill="true"],.cxr-ui-stack[data-fill="true"],.cxr-ui-workspace-columns){height:100%;min-height:0;overflow:hidden}
.cxr-react-root *,.cxr-react-root *::before,.cxr-react-root *::after{box-sizing:border-box}
.cxr-ui-stack{display:flex;min-width:0}
.cxr-ui-attachment-placeholder{display:inline-grid;inline-size:30px;block-size:30px;flex:0 0 30px;place-items:center;padding:0;border:1px solid var(--cx-border);border-radius:50%;background:transparent;color:var(--cx-muted);opacity:var(--cx-disabled,.5);cursor:not-allowed}
.cxr-ui-attachment-placeholder[data-size="32"]{inline-size:32px;block-size:32px;flex-basis:32px}
.cxr-ui-attachment-placeholder .cordisx-host-icon,.cxr-ui-attachment-placeholder .cordisx-host-icon>svg{inline-size:16px;block-size:16px}
.cxr-ui-agent-avatar{display:inline-grid;width:32px;height:32px;place-items:center;overflow:hidden;border-radius:50%}.cxr-ui-agent-avatar>.cxa-avatar{width:100%;height:100%}
.cxr-ui-icon{display:inline-flex;flex:0 0 auto;inline-size:1em;block-size:1em;align-items:center;justify-content:center;line-height:0;vertical-align:middle}
.cxr-ui-icon>.cordisx-host-icon{display:inline-flex;flex:0 0 100%;inline-size:100%;block-size:100%;align-items:center;justify-content:center;line-height:0}
.cxr-ui-icon>svg,.cxr-ui-icon>.cordisx-host-icon>:is(svg,img){display:block;inline-size:100%;block-size:100%}
.cxr-ui-brand-icon{--cxr-brand-size:16px;display:inline-flex;flex:0 0 var(--cxr-brand-size);inline-size:var(--cxr-brand-size);block-size:var(--cxr-brand-size);align-items:center;justify-content:center;color:currentColor;line-height:0;vertical-align:middle;pointer-events:none;user-select:none}
.cxr-ui-brand-icon[data-size="14"]{--cxr-brand-size:14px}
.cxr-ui-brand-icon[data-size="16"]{--cxr-brand-size:16px}
.cxr-ui-brand-icon[data-size="18"]{--cxr-brand-size:18px}
.cxr-ui-brand-icon[data-size="20"]{--cxr-brand-size:20px}
.cxr-ui-brand-icon>span{display:inline-flex;flex:0 0 100%;inline-size:100%;block-size:100%;align-items:center;justify-content:center;overflow:hidden;border-radius:3px;color:currentColor;line-height:0}
.cxr-ui-brand-icon :is(svg,img){display:block;inline-size:100%;block-size:100%;max-inline-size:100%;max-block-size:100%;object-fit:contain;color:currentColor}
:is([data-cordisx-app-theme="dark"],[data-theme="dark"]) .cxr-ui-brand-icon [data-selector-brand="openai"]>img{filter:invert(1)}
.cxr-ui-card{min-width:0;padding:16px;border:1px solid var(--cx-border);border-radius:12px;background:var(--cx-surface-raised);color:var(--cx-text)}
.cxr-ui-text{margin:0;color:var(--cx-text)}
.cxr-ui-text[data-tone="muted"]{color:var(--cx-muted)}
.cxr-ui-text[data-tone="danger"]{color:var(--cx-danger)}
.cxr-ui-heading{margin:0;color:var(--cx-text);font:inherit;font-size:16px;font-weight:650;line-height:1.35}
.cxr-ui-button{appearance:none;display:inline-flex;align-items:center;justify-content:center;min-height:34px;padding:6px 13px;border:1px solid transparent;border-radius:8px;font:inherit;font-weight:600;cursor:pointer;transition:background-color .14s ease,border-color .14s ease,opacity .14s ease}
.cxr-ui-button:focus-visible{outline:2px solid var(--cx-focus);outline-offset:2px}
.cxr-ui-button:disabled{cursor:not-allowed;opacity:var(--cx-disabled)}
.cxr-ui-button[data-variant="primary"]{background:var(--cx-primary);color:var(--cx-primary-text)}
.cxr-ui-button[data-variant="secondary"]{border-color:var(--cx-border);background:var(--cx-surface-raised);color:var(--cx-text)}
.cxr-ui-button[data-variant="ghost"]{background:transparent;color:var(--cx-text)}
.cxr-ui-button[data-variant="danger"]{border-color:color-mix(in srgb,var(--cx-danger) 48%,transparent);background:color-mix(in srgb,var(--cx-danger) 14%,transparent);color:var(--cx-danger)}
.cxr-ui-button:not(:disabled):hover{background-image:linear-gradient(var(--cx-hover),var(--cx-hover))}
.cxr-ui-horizontal-split-pane{display:grid;width:100%;height:100%;min-width:0;min-height:0;overflow:hidden}
.cxr-ui-horizontal-split-pane[data-left-collapsed]{transition:grid-template-columns 220ms cubic-bezier(.22,1,.36,1)}
.cxr-ui-horizontal-split-pane[data-dragging="true"]{transition:none}
.cxr-ui-horizontal-split-pane__pane{min-width:0;min-height:0;overflow:hidden}
.cxr-ui-horizontal-split-pane__pane[hidden]{display:none}
.cxr-ui-horizontal-split-pane__pane[data-pane="left"]{opacity:1;visibility:visible;transition:opacity 180ms cubic-bezier(.22,1,.36,1),visibility 0ms linear 0ms}
.cxr-ui-horizontal-split-pane__pane[data-pane="left"][data-collapsed="true"]{opacity:0;visibility:hidden;pointer-events:none;transition:opacity 160ms cubic-bezier(.22,1,.36,1),visibility 0ms linear 220ms}
.cxr-ui-horizontal-split-pane__separator{position:relative;z-index:2;min-width:9px;min-height:0;cursor:col-resize;touch-action:none;outline:none;transition:opacity 160ms cubic-bezier(.22,1,.36,1)}
.cxr-ui-horizontal-split-pane__separator[data-separator="hairline"]{min-width:1px}
.cxr-ui-horizontal-split-pane__separator[data-collapsed="true"]{min-width:0;opacity:0;pointer-events:none}
.cxr-ui-horizontal-split-pane__separator[data-separator="hairline"]::after{position:absolute;inset-block:0;left:50%;width:9px;content:"";transform:translateX(-50%)}
.cxr-ui-horizontal-split-pane__separator::before{position:absolute;inset-block:0;left:50%;width:1px;background:var(--cx-border);content:"";transform:translateX(-50%);transition:background-color .14s ease,width .14s ease}
.cxr-ui-horizontal-split-pane__separator:hover::before,.cxr-ui-horizontal-split-pane__separator:focus-visible::before{width:2px;background:var(--cx-focus)}
@media (pointer:coarse){.cxr-ui-horizontal-split-pane__separator::after{position:absolute;inset-block:0;left:50%;width:15px;content:"";transform:translateX(-50%)}}
.cxr-ui-workspace-columns{display:flex;width:100%;height:100%;min-width:0;min-height:0;overflow:hidden}
.cxr-ui-workspace-columns__split{flex:1;min-width:0;min-height:0}
.cxr-ui-workspace-columns__middle,.cxr-ui-workspace-columns__main{display:flex;flex-direction:column;width:100%;height:100%;min-width:0;min-height:0;overflow:hidden}
.cxr-ui-workspace-columns__middle{background:var(--cx-surface-raised)}
.cxr-ui-workspace-columns[data-workspace-mode="wide"] .cxr-ui-workspace-columns__middle{width:var(--cxr-split-left-size,100%);min-width:var(--cxr-split-left-size,0);transform:translateX(0);transition:transform 220ms cubic-bezier(.22,1,.36,1)}
.cxr-ui-workspace-columns[data-workspace-mode="wide"] .cxr-ui-workspace-columns__middle[data-collapsed="true"]{transform:translateX(-12px)}
.cxr-ui-workspace-columns__middle:focus,.cxr-ui-workspace-columns__main:focus{outline:none}
.cxr-ui-workspace-columns[data-workspace-mode="narrow"]{position:relative;overflow:hidden}
.cxr-ui-workspace-columns[data-workspace-mode="narrow"] .cxr-ui-horizontal-split-pane{position:relative;overflow:hidden;grid-template-columns:minmax(0,1fr)}
.cxr-ui-workspace-columns[data-workspace-mode="narrow"] .cxr-ui-horizontal-split-pane__pane[data-pane="left"]{position:absolute;inset-block:0;inset-inline-start:0;z-index:2;width:var(--cxr-workspace-drawer-width,min(300px,84vw));max-width:100%;height:100%;border-inline-end:1px solid var(--cx-border);background:var(--cx-surface-raised);box-shadow:8px 0 24px rgb(0 0 0 / 16%);opacity:1;visibility:visible;transform:translateX(-100%);pointer-events:none;transition:transform 240ms cubic-bezier(.22,1,.36,1)}
.cxr-ui-workspace-columns[data-workspace-mode="narrow"][data-workspace-pane="middle"] .cxr-ui-horizontal-split-pane__pane[data-pane="left"]{opacity:1;visibility:visible;transform:translateX(0);pointer-events:auto}
.cxr-ui-workspace-columns[data-workspace-mode="narrow"] .cxr-ui-horizontal-split-pane__pane[data-pane="right"]{position:relative;z-index:1;width:100%;height:100%;transform:none;transition:transform 240ms cubic-bezier(.22,1,.36,1)}
.cxr-ui-workspace-columns[data-workspace-mode="narrow"][data-workspace-pane="middle"] .cxr-ui-horizontal-split-pane__pane[data-pane="right"]{transform:translateX(var(--cxr-workspace-drawer-width,min(300px,84vw)))}
.cxr-ui-workspace-columns__scrim{position:absolute;inset:0;z-index:3;background:color-mix(in srgb,var(--cx-shadow,rgb(0 0 0 / 32%)) 55%,transparent);cursor:pointer;transition:opacity 200ms ease}
.cxr-ui-workspace-columns__collapsed-header,.cxr-ui-workspace-columns__narrow-bar{display:flex;align-items:center;gap:8px;min-height:var(--cx-header-height,53px);padding:var(--cx-header-padding-block,10px) var(--cx-page-inset,22px);border-bottom:1px solid var(--cx-border);flex:none}
.cxr-ui-workspace-columns__middle-bar{display:flex;align-items:center;justify-content:flex-end;gap:2px;min-height:var(--cx-header-height,53px);padding:var(--cx-header-padding-block,10px) var(--cx-column-inset,12px);border-bottom:1px solid var(--cx-border);flex:none}
.cxr-ui-workspace-columns__collapsed-header .cxr-ui-workspace-columns__expand,.cxr-ui-workspace-columns__middle-bar .cxr-ui-workspace-columns__collapse{width:var(--cx-header-control-size,32px);height:var(--cx-header-control-size,32px);border:0;border-radius:8px;flex:none}
.cxr-ui-workspace-columns__back{gap:6px}
.cxr-ui-hover-card__trigger:focus-visible{outline:2px solid var(--cx-focus);outline-offset:2px}
.cxr-ui-hover-card__content{position:fixed;z-index:2147483600;max-width:min(24rem,calc(100vw - 16px));max-height:calc(100vh - 16px);overflow:auto;border:1px solid var(--cx-border);border-radius:10px;padding:10px 12px;background:var(--cx-surface-raised);color:var(--cx-text);box-shadow:0 8px 28px var(--cx-shadow);visibility:hidden}
.cxr-ui-popover__anchor{display:inline-flex;align-items:center}
.cxr-ui-popover__content{position:fixed;z-index:2147483600;max-width:calc(100vw - 16px);max-height:calc(100vh - 16px);overflow:auto;border:1px solid var(--cx-border);border-radius:10px;padding:6px;background:var(--cx-surface-raised);color:var(--cx-text);box-shadow:0 8px 28px var(--cx-shadow);visibility:hidden}
.cxr-ui-select{position:relative;min-width:0}.cxr-ui-select-trigger{display:flex;width:100%;min-height:38px;align-items:center;gap:8px;border:1px solid var(--cx-border);border-radius:8px;padding:7px 10px;background:var(--cx-surface-raised);color:var(--cx-text);font:inherit;text-align:left;cursor:pointer}.cxr-ui-select[data-density="compact"]{--cx-filter-control-height:30px;--cx-filter-control-gap:6px;--cx-filter-control-radius:7px}.cxr-ui-select[data-density="compact"] .cxr-ui-select-trigger{min-height:var(--cx-filter-control-height);gap:var(--cx-filter-control-gap);border-radius:var(--cx-filter-control-radius);padding:4px 8px}.cxr-ui-select-trigger:focus-visible{border-color:var(--cx-primary);outline:2px solid var(--cx-focus);outline-offset:1px}.cxr-ui-select-trigger:disabled{cursor:not-allowed;opacity:var(--cx-disabled)}.cxr-ui-select-label{min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.cxr-ui-select-caret{inline-size:16px;block-size:16px;flex:0 0 16px;margin-inline-start:auto;color:var(--cx-muted);transition:transform .14s ease}.cxr-ui-select[data-open="true"] .cxr-ui-select-caret{transform:rotate(180deg)}.cxr-ui-select-list{position:absolute;z-index:20;top:calc(100% + 5px);left:0;right:0;display:grid;gap:2px;border:1px solid var(--cx-border);border-radius:8px;padding:4px;background:var(--cx-surface-raised);box-shadow:0 12px 30px var(--cx-shadow)}.cxr-ui-select-option{display:flex;min-height:34px;align-items:center;gap:8px;border:0;border-radius:6px;padding:6px 8px;background:transparent;color:var(--cx-text);font:inherit;text-align:left;cursor:pointer}.cxr-ui-select-option:hover,.cxr-ui-select-option[aria-selected="true"]{background:var(--cx-hover)}
.cxr-ui-pan-zoom-canvas{position:relative;width:100%;height:100%;min-width:0;min-height:0;overflow:hidden;overscroll-behavior:contain;touch-action:none;cursor:grab;outline:none;user-select:none;-webkit-user-select:none}.cxr-ui-pan-zoom-canvas[data-dragging="true"]{cursor:grabbing}.cxr-ui-pan-zoom-canvas:focus-visible{outline:2px solid var(--cx-focus);outline-offset:-2px}.cxr-ui-pan-zoom-canvas__content{position:absolute;top:0;left:0;width:max-content;height:max-content;min-width:max-content;transform-origin:0 0;will-change:transform;-webkit-user-drag:none}.cxr-ui-pan-zoom-canvas[data-dragging="true"] .cxr-ui-pan-zoom-canvas__content{pointer-events:none}.cxr-ui-action-toolbar{display:flex;align-items:center;overflow:hidden;border:1px solid var(--cx-border);border-radius:7px;background:var(--cx-surface-raised)}.cxr-ui-icon-action{display:grid;width:29px;height:29px;place-items:center;border:0;padding:0;background:transparent;color:var(--cx-muted);cursor:pointer}.cxr-ui-action-toolbar .cxr-ui-icon-action+.cxr-ui-icon-action{border-inline-start:1px solid var(--cx-border)}.cxr-ui-icon-action:hover:not(:disabled){background:var(--cx-hover);color:var(--cx-text)}.cxr-ui-icon-action:focus-visible{outline:2px solid var(--cx-focus);outline-offset:-2px}.cxr-ui-icon-action:disabled{cursor:not-allowed;opacity:var(--cx-disabled)}.cxr-ui-pan-zoom-canvas__controls{position:absolute;z-index:2;top:10px;right:10px;box-shadow:none}.cxr-ui-canvas-control-icon{inline-size:16px;block-size:16px}.cxr-ui-visually-hidden{position:absolute!important;width:1px!important;height:1px!important;overflow:hidden!important;clip:rect(0 0 0 0)!important;white-space:nowrap!important;clip-path:inset(50%)!important}
@media (prefers-reduced-motion:reduce){.cxr-ui-select-caret,.cxr-ui-horizontal-split-pane[data-left-collapsed],.cxr-ui-horizontal-split-pane__pane[data-pane="left"],.cxr-ui-horizontal-split-pane__separator,.cxr-ui-workspace-columns[data-workspace-mode="wide"] .cxr-ui-workspace-columns__middle,.cxr-ui-workspace-columns[data-workspace-mode="narrow"] .cxr-ui-horizontal-split-pane__pane,.cxr-ui-workspace-columns__scrim{transition:none}}
.cxr-ui-empty{display:flex;min-height:180px;flex-direction:column;align-items:center;justify-content:center;gap:8px;padding:24px;text-align:center;color:var(--cx-muted)}
.cxr-ui-empty-title{color:var(--cx-text);font-size:16px;font-weight:650}
.cxr-ui-error{display:grid;min-height:180px;place-content:center;gap:6px;padding:24px;text-align:center;color:var(--cx-danger)}
.cxr-ui-selection-rail{display:flex;min-width:0;flex-direction:column;gap:4px;padding:4px;border:1px solid var(--cx-border);border-radius:10px;background:var(--cx-surface)}
.cxr-ui-selection-rail[data-layout="horizontal"]{flex-direction:row;overflow-x:auto}
.cxr-ui-selection-rail-item{appearance:none;display:grid;min-width:0;gap:2px;border:0;border-radius:7px;padding:9px 10px;background:transparent;color:var(--cx-text);font:inherit;text-align:left;cursor:pointer}
.cxr-ui-selection-rail[data-layout="horizontal"] .cxr-ui-selection-rail-item{min-width:max-content}
.cxr-ui-selection-rail-item:hover:not(:disabled){background:var(--cx-hover)}
.cxr-ui-selection-rail-item[aria-selected="true"]{background:color-mix(in srgb,var(--cx-primary) 14%,var(--cx-surface-raised));color:var(--cx-text)}
.cxr-ui-selection-rail-item:focus-visible{outline:2px solid var(--cx-focus);outline-offset:1px}
.cxr-ui-selection-rail-item:disabled{cursor:not-allowed;opacity:var(--cx-disabled)}
.cxr-ui-selection-rail-label{font-weight:620;line-height:1.35}.cxr-ui-selection-rail-description{color:var(--cx-muted);font-size:12px;line-height:1.35}
.cxr-ui-markdown{width:100%;max-width:none;min-width:0;margin:0;color:var(--cx-text);font-size:13px;line-height:1.65;overflow-wrap:anywhere}
.cxr-ui-markdown>:first-child{margin-top:0}.cxr-ui-markdown>:last-child{margin-bottom:0}
.cxr-ui-markdown h1,.cxr-ui-markdown h2,.cxr-ui-markdown h3,.cxr-ui-markdown h4{margin:1.55em 0 .65em;line-height:1.3}.cxr-ui-markdown h1{padding-bottom:.35em;border-bottom:1px solid var(--cx-border);font-size:22px}.cxr-ui-markdown h2{padding-bottom:.3em;border-bottom:1px solid var(--cx-border);font-size:18px}.cxr-ui-markdown h3{font-size:15px}
.cxr-ui-markdown p,.cxr-ui-markdown ul,.cxr-ui-markdown ol,.cxr-ui-markdown blockquote,.cxr-ui-markdown pre,.cxr-ui-markdown table{margin:0 0 1em}.cxr-ui-markdown ul,.cxr-ui-markdown ol{padding-left:1.65em}.cxr-ui-markdown li+li{margin-top:.3em}
.cxr-ui-markdown a{color:var(--cx-primary);text-decoration-thickness:1px;text-underline-offset:2px}.cxr-ui-markdown code{border-radius:5px;padding:.15em .35em;background:var(--cx-hover);font:.9em/1.45 ui-monospace,SFMono-Regular,Menlo,monospace}.cxr-ui-markdown pre{max-width:100%;overflow:auto;border:1px solid var(--cx-border);border-radius:9px;padding:12px;background:var(--cx-surface-raised)}.cxr-ui-markdown pre code{padding:0;background:transparent;color:inherit;white-space:pre}.cxr-ui-markdown pre code[data-shiki-theme]{display:block}.cxr-ui-markdown .cxm-readme-code-line{display:block;min-height:1.45em}
.cxr-ui-markdown blockquote{border-left:3px solid var(--cx-border);padding-left:12px;color:var(--cx-muted)}.cxr-ui-markdown table{display:block;max-width:100%;overflow-x:auto;border-collapse:collapse}.cxr-ui-markdown th,.cxr-ui-markdown td{border:1px solid var(--cx-border);padding:6px 9px;text-align:left}.cxr-ui-markdown picture{display:block;max-width:100%;margin:0 0 1em}.cxr-ui-markdown img,.cxr-ui-markdown video{display:block;max-width:100%;height:auto;border-radius:9px;background:var(--cx-surface-raised)}.cxr-ui-markdown picture>img{margin:0 auto}.cxr-ui-markdown video{width:100%}
${PUBLIC_INFORMATION_STYLES}
${PUBLIC_REASONING_SLIDER_STYLES}
${SESSION_EXECUTION_POLICY_CONTROL_STYLES}
${HOST_DIALOG_STYLES}
${searchableMenuCss}
${publicFormControlsCss}
${messageComposerCss}
${splitWorkbenchCss}
`

function joinClassName(...values: (string | undefined)[]): string {
  return values.filter((value): value is string => value !== undefined && value !== '').join(' ')
}

const LazyBrandIconImpl = React.lazy(async () => ({
  default: (await import('./host-ui/PublicBrandIcon.js')).PublicBrandIcon,
}))

function LazyPublicBrandIcon(props: BrandIconProps): React.ReactElement {
  return React.createElement(
    React.Suspense,
    {
      fallback: React.createElement('span', {
        className: joinClassName('cxr-ui-brand-icon', props.className),
        'data-size': props.size ?? 16,
        'aria-hidden': props['aria-label'] === undefined,
      }),
    },
    React.createElement(LazyBrandIconImpl, props),
  )
}

const LazySchemaFormImpl = React.lazy(async () => ({
  default: (await import('./host-ui/SchemaForm.js')).SchemaForm,
}))

function LazySchemaFormImplWrapper(props: HostSchemaFormOptions): React.ReactElement {
  return React.createElement(
    React.Suspense,
    {
      fallback: React.createElement('div', {
        className: 'cxh-tdesign-root cxf-react-form',
        'data-schema-form': props.identity,
      }),
    },
    React.createElement(LazySchemaFormImpl, props),
  )
}

const LazySchemaForm = Object.assign(LazySchemaFormImplWrapper, {
  supportsDeclarativeFields: true as const,
})

const LazyMarkdownViewerImpl = React.lazy(async () => ({
  default: (await import('./host-ui/PublicMarkdownViewer.js')).PublicMarkdownViewer,
}))

function LazyPublicMarkdownViewer(props: PublicMarkdownViewerProps): React.ReactElement {
  return React.createElement(
    React.Suspense,
    {
      fallback: React.createElement('article', {
        className: joinClassName('cxr-ui-markdown', 'cxm-readme', props.className),
        'aria-label': props['aria-label'],
      }),
    },
    React.createElement(LazyMarkdownViewerImpl, props),
  )
}

function gapValue(gap: StackProps['gap']): string {
  if (typeof gap === 'number') return `${gap}px`
  if (gap === 'small') return '8px'
  if (gap === 'large') return '24px'
  return '16px'
}

function Button(
  { variant = 'secondary', size, presentation, className, type = 'button', ...props }: ButtonProps,
): React.ReactElement {
  return React.createElement('button', {
    ...props,
    type,
    className: joinClassName(presentation === 'icon' ? 'cxr-ui-icon-action' : 'cxr-ui-button', className),
    'data-variant': variant,
    'data-size': size,
  })
}

function Stack({
  fill = false,
  direction = 'column',
  gap = 'medium',
  align,
  justify,
  wrap = false,
  className,
  style,
  ...props
}: StackProps): React.ReactElement {
  return React.createElement('div', {
    ...props,
    className: joinClassName('cxr-ui-stack', className),
    'data-fill': fill || undefined,
    style: {
      ...(fill ? { height: '100%', minHeight: 0, minWidth: 0, overflow: 'hidden' } : {}),
      flexDirection: direction,
      gap: gapValue(gap),
      alignItems: align,
      justifyContent: justify,
      flexWrap: wrap ? 'wrap' : 'nowrap',
      ...style,
    },
  })
}

function Card({ as = 'section', className, ...props }: CardProps): React.ReactElement {
  return React.createElement(as, { ...props, className: joinClassName('cxr-ui-card', className) })
}

function Text({ as = 'p', tone = 'default', className, ...props }: TextProps): React.ReactElement {
  return React.createElement(as, {
    ...props,
    className: joinClassName('cxr-ui-text', className),
    'data-tone': tone,
  })
}

function Heading({ level = 2, className, ...props }: HeadingProps): React.ReactElement {
  return React.createElement(`h${level}`, { ...props, className: joinClassName('cxr-ui-heading', className) })
}

function EmptyState({ title, description, action, className, ...props }: EmptyStateProps): React.ReactElement {
  return React.createElement(
    'div',
    { ...props, className: joinClassName('cxr-ui-empty', className) },
    React.createElement('div', { className: 'cxr-ui-empty-title' }, title),
    description === undefined ? null : React.createElement('div', undefined, description),
    action === undefined ? null : React.createElement('div', undefined, action),
  )
}

export function Icon({ name, className, ...props }: IconProps): React.ReactElement {
  const hostSurfaceToken = name === 'host:copy'
    ? 'action.copy'
    : name.startsWith('host:')
    ? name
    : name === 'folder'
    ? 'host:folder'
    : name === 'folder-open'
    ? 'host:folder-open'
    : name === 'file'
    ? 'host:file'
    : name === 'role'
    ? 'host:people'
    : name === 'session'
    ? 'host:history'
    : name === 'relationship'
    ? 'host:hierarchy'
    : name === 'fit'
    ? 'host:fit'
    : name === 'reset'
    ? 'host:reset'
    : name === 'account'
    ? 'host:people'
    : name === 'refresh'
    ? 'action.refresh'
    : name === 'logout'
    ? 'action.disable'
    : name === 'runtime'
    ? 'action.resume'
    : name === 'readiness'
    ? 'status.success'
    : name === 'health'
    ? 'navigation.runtime'
    : undefined
  if (hostSurfaceToken !== undefined) {
    return React.createElement('span', {
      ...props,
      className: joinClassName('cxr-ui-icon', className),
      'aria-hidden': props['aria-label'] === undefined,
    }, React.createElement(HostIcon, { token: name, surfaceToken: hostSurfaceToken }))
  }
  const paths: Readonly<Record<string, string>> = {
    search:
      'M10.5 4a6.5 6.5 0 1 0 4.05 11.58L19 20l1-1-4.42-4.45A6.5 6.5 0 0 0 10.5 4Zm0 2a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9Z',
    create: 'M5 3h10l4 4v14H5V3Zm2 2v14h10V8h-3V5H7Zm4 5h2v2h2v2h-2v2h-2v-2H9v-2h2v-2Z',
    success: 'm5 12 4 4L19 6l1.4 1.4L9 18.8l-5.4-5.4L5 12Z',
    'host:tags': 'M3 5V3h8l10 10-8 8L3 11V5Zm2 0v5.17l8 8L18.17 13l-8-8H5Zm3 1.5A1.5 1.5 0 1 1 8 9a1.5 1.5 0 0 1 0-3Z',
    'host:folder': 'M3 5h7l2 2h9v12H3V5Zm2 2v10h14V9h-7.83l-2-2H5Z',
    'host:key':
      'M14 4a6 6 0 0 0-5.66 8H3v4h3v3h4v-3h2v-2.34A6 6 0 1 0 14 4Zm0 2a4 4 0 1 1-3.36 6.17L10.34 12H5v2h3v3h1v-3h2.2l.3-.76A4 4 0 0 1 14 6Zm2 2a1 1 0 1 1 0 2 1 1 0 0 1 0-2Z',
  }
  const path = paths[name] ?? 'M5 5h14v14H5V5Zm2 2v10h10V7H7Z'
  const icon = React.createElement('svg', {
    viewBox: '0 0 24 24',
    width: 18,
    height: 18,
    fill: 'currentColor',
    focusable: false,
  }, React.createElement('path', { d: path }))
  return React.createElement('span', {
    ...props,
    className: joinClassName('cxr-ui-icon', className),
    'aria-hidden': props['aria-label'] === undefined,
  }, icon)
}

function Select({
  options,
  onChange,
  className,
  'aria-label': ariaLabel,
  title,
  placeholder,
  value,
  prefixIcon,
  density = 'default',
  portal = false,
  disabled = false,
  'data-select-id': dataSelectId,
}: SelectProps): React.ReactElement {
  const [open, setOpen] = React.useState(false)
  const rootRef = React.useRef<HTMLDivElement>(null)
  const trigger = React.useRef<HTMLButtonElement>(null)
  const optionElements = React.useRef(new Map<string, HTMLButtonElement>())
  const selected = options.find(option => option.value === value)
    ?? (placeholder === undefined ? options[0] : undefined)
  const displayLabel = selected?.label ?? placeholder ?? ''
  const focusOption = (index: number): void => {
    const option = options.at(index)
    if (option === undefined) return
    queueMicrotask(() => optionElements.current.get(option.value)?.focus({ preventScroll: true }))
  }
  const close = (): void => {
    setOpen(false)
    queueMicrotask(() => trigger.current?.focus({ preventScroll: true }))
  }
  const openAt = (index: number): void => {
    if (disabled || options.length === 0) return
    setOpen(true)
    focusOption(index)
  }
  React.useEffect(() => {
    if (!open || portal) return
    const doc = rootRef.current?.ownerDocument
    if (doc == null) return
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target
      if (target instanceof Node && rootRef.current?.contains(target)) return
      setOpen(false)
    }
    doc.addEventListener('pointerdown', handlePointerDown, true)
    return () => doc.removeEventListener('pointerdown', handlePointerDown, true)
  }, [open, portal])
  const optionKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number): void => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
      return
    }
    const next = event.key === 'ArrowDown'
      ? (index + 1) % options.length
      : event.key === 'ArrowUp'
      ? (index - 1 + options.length) % options.length
      : event.key === 'Home'
      ? 0
      : event.key === 'End'
      ? options.length - 1
      : undefined
    if (next === undefined) return
    event.preventDefault()
    event.stopPropagation()
    focusOption(next)
  }
  const triggerButton = React.createElement(
    'button',
    {
      ref: trigger,
      type: 'button',
      className: 'cxr-ui-select-trigger',
      'aria-label': ariaLabel,
      title: title ?? displayLabel,
      'aria-haspopup': 'listbox',
      'aria-expanded': open,
      'data-select-id': dataSelectId,
      disabled,
      onClick: () => {
        if (!disabled && options.length > 0) setOpen(current => !current)
      },
      onKeyDown: (event: React.KeyboardEvent<HTMLButtonElement>) => {
        if (event.key === 'Escape' && open) {
          event.preventDefault()
          event.stopPropagation()
          close()
          return
        }
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
        event.preventDefault()
        event.stopPropagation()
        openAt(event.key === 'ArrowDown' ? 0 : options.length - 1)
      },
    },
    prefixIcon ?? selected?.prefixIcon,
    React.createElement('span', { className: 'cxr-ui-select-label' }, displayLabel),
    React.createElement(HostIcon, {
      token: 'control.chevron-down',
      className: 'cxr-ui-select-caret',
      size: 16,
    }),
  )
  const optionButtons = options.map((option, index) =>
    React.createElement(
      'button',
      {
        ref: (element: HTMLButtonElement | null) => {
          if (element === null) optionElements.current.delete(option.value)
          else optionElements.current.set(option.value, element)
        },
        key: option.value,
        type: 'button',
        className: 'cxr-ui-select-option',
        role: 'option',
        'aria-selected': option.value === value,
        'data-option-value': option.value,
        onKeyDown: (event: React.KeyboardEvent<HTMLButtonElement>) => optionKeyDown(event, index),
        onClick: () => {
          onChange(option.value)
          close()
        },
      },
      option.prefixIcon,
      React.createElement('span', undefined, option.label),
    )
  )
  if (portal) {
    return React.createElement(
      'div',
      {
        ref: rootRef,
        className: joinClassName(
          'cxr-ui-select',
          density === 'compact' ? 'cxr-ui-filter-control' : undefined,
          className,
        ),
        'data-density': density,
        'data-open': open,
        'data-select-id': dataSelectId,
      },
      React.createElement(Popover, {
        open,
        onOpenChange: setOpen,
        placement: 'bottom',
        align: 'start',
        role: 'listbox',
        ...(ariaLabel === undefined ? {} : { 'aria-label': ariaLabel }),
        trigger: triggerButton,
        content: React.createElement('div', { className: 'cxr-ui-select-popover-list' }, optionButtons),
      }),
    )
  }
  return React.createElement(
    'div',
    {
      ref: rootRef,
      className: joinClassName('cxr-ui-select', density === 'compact' ? 'cxr-ui-filter-control' : undefined, className),
      'data-density': density,
      'data-open': open,
      'data-select-id': dataSelectId,
    },
    triggerButton,
    open
      ? React.createElement(
        'div',
        { className: 'cxr-ui-select-list', role: 'listbox', 'aria-label': ariaLabel },
        optionButtons,
      )
      : null,
  )
}

interface ErrorBoundaryProps {
  readonly children: React.ReactNode
}

interface ErrorBoundaryState {
  readonly error?: Error
}

class SharedReactErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = {}

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }

  componentDidCatch(error: Error): void {
    console.error('[cordisx] React plugin page failed', error)
  }

  render(): React.ReactNode {
    if (this.state.error !== undefined) {
      return React.createElement(
        'div',
        { className: 'cxr-ui-error', role: 'alert' },
        React.createElement('strong', undefined, 'Plugin page failed to render'),
        React.createElement('span', undefined, this.state.error.message),
      )
    }
    return this.props.children
  }
}

export interface SharedReactRuntime {
  readonly React: typeof React
  readonly reactDom: typeof ReactDOM
  readonly reactDomClient: typeof ReactDOMClient
  readonly jsxRuntime: typeof jsxRuntime
  readonly jsxDevRuntime: typeof jsxDevRuntime
  readonly ui: Readonly<{
    Dialog: typeof Dialog
    DialogProvider: typeof DialogProvider
    defineDialog: typeof defineDialog
    useDialog: typeof useDialog
    ActionGroup: typeof ActionGroup
    AttachmentPlaceholder: typeof AttachmentPlaceholder
    AgentAvatar: typeof AgentAvatar
    Button: typeof Button
    IconButton: typeof IconButton
    Input: typeof Input
    Switch: typeof Switch
    Textarea: typeof Textarea
    Card: typeof Card
    Disclosure: (props: DisclosureProps) => React.ReactElement
    EmptyState: typeof EmptyState
    LoadingState: typeof LoadingState
    FieldList: (props: FieldListProps) => React.ReactElement
    FilterToolbar: typeof FilterToolbar
    Heading: typeof Heading
    IdentityVisual: typeof IdentityVisual
    HorizontalSplitPane: typeof HorizontalSplitPane
    WorkspaceColumns: typeof WorkspaceColumns
    SplitWorkbench: typeof SplitWorkbench
    HoverCard: typeof HoverCard
    Popover: typeof Popover
    SearchableMenu: typeof PublicSearchableMenu
    PanZoomCanvas: typeof PanZoomCanvas
    ResourceViewer: typeof ResourceViewer
    ResourceViewerProvider: typeof ResourceViewerProvider
    useResourceViewer: typeof useResourceViewer
    BrandIcon: typeof PublicBrandIconComponent
    Icon: typeof Icon
    MarkdownEditor: typeof PublicMarkdownEditorComponent
    MarkdownViewer: typeof PublicMarkdownViewerComponent
    MessageComposer: typeof MessageComposer
    SearchField: typeof SearchField
    SidebarSearchBar: typeof SidebarSearchBar
    NavTree: typeof NavTree
    NavTreeGroup: typeof NavTreeGroup
    NavTreeItem: typeof NavTreeItem
    Select: typeof Select
    SchemaForm: typeof SchemaFormComponent
    SelectionRail: typeof PublicSelectionRail
    ReasoningSlider: typeof PublicReasoningSlider
    SessionExecutionPolicyControl: typeof SessionExecutionPolicyControl
    Stack: typeof Stack
    StatusBadge: (props: StatusBadgeProps) => React.ReactElement
    Text: typeof Text
  }>
  readonly defineReactVisual: typeof defineReactVisual
  readonly defineReactPage: <Messages extends CordisXMessageDefinition<Messages> = CordisXMessageSchema>(
    component: CordisXReactPageComponent<Messages>,
    options?: { readonly routeUpdates: 'same-page/v1' },
  ) => CordisXPageMount<Messages>
  dispose(): void
}

declare global {
  var __cordisxSharedReactRuntime: SharedReactRuntime | undefined
}

/** Publish one Host-owned React singleton for every plugin in this renderer generation. */
export function installSharedReactRuntime(
  document: Document,
  options: { readonly externalStyles?: boolean } = {},
): SharedReactRuntime {
  if (globalThis.__cordisxSharedReactRuntime !== undefined) {
    throw new Error('CordisX shared React runtime is already installed')
  }
  const style = options.externalStyles ? undefined : document.createElement('style')
  const view = document.defaultView
  const installedAnimationFrameFallback = view !== null && typeof view.requestAnimationFrame !== 'function'
  if (installedAnimationFrameFallback) {
    view.requestAnimationFrame = callback => view.setTimeout(() => callback(view.performance.now()), 16)
    view.cancelAnimationFrame = handle => view.clearTimeout(handle)
  }
  if (style) {
    style.dataset.cordisxSharedReact = 'true'
    style.textContent = SHARED_REACT_STYLES
    ;(document.head ?? document.documentElement).append(style)
  }
  const theme = new HostThemeProjection(document)
  const roots = new Set<Root>()
  let disposed = false

  const defineReactPage: SharedReactRuntime['defineReactPage'] = (component, settings) => context => {
    if (disposed) throw new Error('CordisX shared React runtime is disposed')
    const root = createRoot(context.container)
    roots.add(root)
    context.container.classList.add('cxr-react-root')
    const detachTheme = theme.attach(context.container)
    let unmountPromise: Promise<void> | undefined
    const unmount = (): Promise<void> => {
      if (unmountPromise !== undefined) return unmountPromise
      context.signal.removeEventListener('abort', unmount)
      roots.delete(root)
      unmountPromise = new Promise<void>(resolve => queueMicrotask(resolve)).then(() => {
        root.unmount()
        detachTheme()
        context.container.classList.remove('cxr-react-root')
      })
      return unmountPromise
    }
    context.signal.addEventListener('abort', unmount, { once: true })
    const {
      container: _container,
      document: _document,
      controls: _controls,
      ...props
    } = context as CordisXPageMountContext
    const ReactivePage = (route: PageRouteSnapshot): React.ReactElement => {
      React.useSyncExternalStore(
        listener => props.localization.subscribe(listener),
        () => props.localization.getSnapshot(),
      )
      return React.createElement(component as CordisXReactPageComponent, { ...props, ...route })
    }
    const render = (route: PageRouteSnapshot) => {
      if (!context.signal.aborted) {
        root.render(React.createElement(
          SharedReactErrorBoundary,
          undefined,
          React.createElement(ResourceViewerProvider, undefined, React.createElement(ReactivePage, route)),
        ))
      }
    }
    render(props)
    if (settings?.routeUpdates === 'same-page/v1' && context.outlet === 'manager.content') {
      registerReactPageRouteUpdates(unmount, render)
    }
    return unmount
  }

  const runtime: SharedReactRuntime = Object.freeze({
    React,
    reactDom: ReactDOM,
    reactDomClient: ReactDOMClient,
    jsxRuntime,
    jsxDevRuntime,
    ui: Object.freeze({
      Dialog,
      DialogProvider,
      defineDialog,
      useDialog,
      ActionGroup,
      AttachmentPlaceholder,
      AgentAvatar,
      Button,
      IconButton,
      Input,
      Switch,
      Textarea,
      Card,
      Disclosure,
      EmptyState,
      LoadingState,
      FieldList,
      FilterToolbar,
      Heading,
      IdentityVisual,
      HorizontalSplitPane,
      WorkspaceColumns,
      SplitWorkbench,
      HoverCard,
      Popover,
      SearchableMenu: PublicSearchableMenu,
      PanZoomCanvas,
      ResourceViewer,
      ResourceViewerProvider,
      useResourceViewer,
      BrandIcon: LazyPublicBrandIcon,
      Icon,
      MarkdownEditor: LazyPublicMarkdownEditor,
      MarkdownViewer: LazyPublicMarkdownViewer,
      MessageComposer,
      SearchField,
      SidebarSearchBar,
      NavTree,
      NavTreeGroup,
      NavTreeItem,
      Select,
      SchemaForm: LazySchemaForm,
      SelectionRail: PublicSelectionRail,
      ReasoningSlider: PublicReasoningSlider,
      SessionExecutionPolicyControl,
      Stack,
      StatusBadge,
      Text,
    }),
    defineReactVisual,
    defineReactPage,
    dispose(): void {
      if (disposed) return
      disposed = true
      for (const root of roots) root.unmount()
      roots.clear()
      theme.dispose()
      style?.remove()
      if (installedAnimationFrameFallback && view !== null) {
        Reflect.deleteProperty(view, 'requestAnimationFrame')
        Reflect.deleteProperty(view, 'cancelAnimationFrame')
      }
      if (globalThis.__cordisxSharedReactRuntime === runtime) {
        globalThis.__cordisxSharedReactRuntime = undefined
      }
    },
  })
  globalThis.__cordisxSharedReactRuntime = runtime
  return runtime
}
export function AttachmentPlaceholder(
  { className, 'aria-label': ariaLabel, title, size = 30 }: AttachmentPlaceholderProps,
) {
  const label = ariaLabel ?? 'Add attachment (unavailable)'
  return React.createElement(
    'button',
    {
      type: 'button',
      disabled: true,
      'aria-disabled': true,
      className: ['cxr-ui-attachment-placeholder', className].filter(Boolean).join(' '),
      'aria-label': label,
      title: title ?? label,
      'data-size': size,
    },
    React.createElement(HostIcon, { token: 'action.add', surfaceToken: 'host:new' }),
  )
}

export function AgentAvatar(
  { participant, fallback = 'initials', className, ...props }: AgentAvatarProps,
) {
  return React.createElement(
    'span',
    { ...props, className: ['cxr-ui-agent-avatar', className].filter(Boolean).join(' ') },
    React.createElement(HostAgentAvatar, {
      participant: {
        id: participant.id,
        name: participant.name,
        ...(participant.avatar === undefined ? {} : { avatar: participant.avatar }),
      },
      fallback,
    }),
  )
}
