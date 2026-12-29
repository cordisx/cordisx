import managerNavigationCss from './manager-navigation.css?inline'
import managerContentCss from './manager-content.css?inline'
import managerRecordSummaryCss from './manager-record-summary.css?inline'
import managerCatalogCss from './manager-catalog.css?inline'
import managerDetailsCss from './manager-details.css?inline'
import managerMarketplaceCss from './manager-marketplace.css?inline'
import managerMarkdownCss from './manager-markdown.css?inline'
import managerPluginDetailsCss from './manager-plugin-details.css?inline'
import managerAboutCss from './manager-about.css?inline'
import managerCollectionCss from './manager-collection.css?inline'
import managerBrowseCss from './manager-browse.css?inline'
import managerSessionReviewCss from './manager-session-review.css?inline'
import managerCompactShellCss from './manager-compact-shell.css?inline'
import desktopWebManagerModalCss from './desktop-web-manager-modal.css?inline'
import managerChatExecutionCss from './manager-chat-execution.css?inline'
import managerAccountsCss from './manager-accounts.css?inline'
import managerApiKeysCss from './manager-api-keys.css?inline'
import managerRbacCss from './manager-rbac.css?inline'
import managerAppearanceCss from './manager-appearance.css?inline'
import managerShortcutsCss from './manager-shortcuts.css?inline'
import managerModelUsageCss from './manager-model-usage.css?inline'
import managerModelUsageToolbarCss from './manager-model-usage-toolbar.css?inline'
import managerModelUsageActivityCss from './manager-model-usage-activity.css?inline'
import managerMeshClusterCss from './manager-mesh-cluster.css?inline'
import managerMeshTopologyCss from './manager-mesh-topology.css?inline'
import managerMeshAddCss from './manager-mesh-add.css?inline'
import managerStandaloneCss from './manager-standalone.css?inline'
import managerAppTitlebarCss from './manager-app-titlebar.css?inline'
import managerNavRailPositionCss from './manager-nav-rail-position.css?inline'
import managerSettingsSearchCss from './manager-settings-search.css?inline'
import managerAccountMenuCss from './manager-account-menu.css?inline'
import managerQuotaPopoverCss from './manager-quota-popover.css?inline'
import managerQuotaDetailCss from './manager-quota-detail.css?inline'
import searchCss from '../host-ui/search.css?inline'
import sidebarSearchBarCss from '../host-ui/sidebar-search-bar.css?inline'
import navTreeCss from '../host-ui/nav-tree.css?inline'
import actionGroupCss from '../host-ui/action-group.css?inline'
import rowActionsCss from '../host-ui/row-actions.css?inline'
import splitWorkbenchCss from '../host-ui/split-workbench.css?inline'
import accountIdentityCss from '../host-ui/account-identity.css?inline'
import brandLoaderCss from '../host-ui/brand-loader.css?inline'
import { PLUGIN_CONSOLE_REACT_STYLES } from './components/PluginConsolePanel.styles.js'
import { HOST_FORM_REACT_STYLES } from '../host-ui/HostForm.styles.js'
import { HOST_TDESIGN_THEME_OVERRIDES } from '../host-ui/tdesign-styles.js'
import { HOST_COLLECTION_STYLES } from '../host-collection.js'
import { HOST_ICON_16PX_CSS } from '../icons.js'
import tdesignReactCss from 'tdesign-react/dist/tdesign.css'

declare const __CORDISX_STANDALONE_EXTERNAL_STYLES__: boolean | undefined

const scopedTDesignReactCss = typeof __CORDISX_STANDALONE_EXTERNAL_STYLES__ !== 'undefined'
    && __CORDISX_STANDALONE_EXTERNAL_STYLES__
  ? ''
  : tdesignReactCss
    .replaceAll(
      ":root.dark,\n:root[theme-mode='dark']",
      ".cxr-root[data-cordisx-app-theme='dark'],\n.cxh-tdesign-root[data-cordisx-app-theme='dark']",
    )
    .replaceAll(
      ":root[theme-mode='dark']",
      ".cxr-root[data-cordisx-app-theme='dark'],\n.cxh-tdesign-root[data-cordisx-app-theme='dark']",
    )

// Keep responsibility modules in the original cascade order, including the
// compact shell overrides after collection styles and before embedded Host styles.
export const REACT_MANAGER_CORE_STYLES = typeof __CORDISX_STANDALONE_EXTERNAL_STYLES__ !== 'undefined'
    && __CORDISX_STANDALONE_EXTERNAL_STYLES__
  ? ''
  : [
    scopedTDesignReactCss,
    HOST_ICON_16PX_CSS,
    searchCss,
    sidebarSearchBarCss,
    navTreeCss,
    actionGroupCss,
    rowActionsCss,
    splitWorkbenchCss,
    brandLoaderCss,
    managerNavigationCss,
    managerContentCss,
    managerRecordSummaryCss,
    managerCatalogCss,
    managerDetailsCss,
    managerMarketplaceCss,
    managerMarkdownCss,
    managerPluginDetailsCss,
    managerAboutCss,
    managerCollectionCss,
    accountIdentityCss,
    managerCompactShellCss,
    managerBrowseCss,
    managerSessionReviewCss,
    desktopWebManagerModalCss,
    PLUGIN_CONSOLE_REACT_STYLES,
    HOST_FORM_REACT_STYLES,
    managerChatExecutionCss,
    managerAccountsCss,
    managerApiKeysCss,
    managerRbacCss,
    managerAppearanceCss,
    managerShortcutsCss,
    managerModelUsageCss,
    managerModelUsageToolbarCss,
    managerModelUsageActivityCss,
    managerMeshClusterCss,
    managerMeshTopologyCss,
    managerMeshAddCss,
    HOST_COLLECTION_STYLES,
  ].join('\n')

export const REACT_MANAGER_STYLES = typeof __CORDISX_STANDALONE_EXTERNAL_STYLES__ !== 'undefined'
    && __CORDISX_STANDALONE_EXTERNAL_STYLES__
  ? ''
  : `${REACT_MANAGER_CORE_STYLES}\n${managerStandaloneCss}\n${managerAppTitlebarCss}\n${managerNavRailPositionCss}\n${managerSettingsSearchCss}\n${managerAccountMenuCss}\n${managerQuotaPopoverCss}\n${managerQuotaDetailCss}\n${HOST_TDESIGN_THEME_OVERRIDES}`
