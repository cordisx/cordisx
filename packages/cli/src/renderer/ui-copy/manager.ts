import type { ProductCopyCatalog } from './types.js'

export const MANAGER_NAVIGATION_COPY = {
  'manager.nav.model-services': { en: 'Model services', 'zh-CN': '模型服务' },
  'manager.nav.model-usage': { en: 'Usage overview', 'zh-CN': '消耗概览' },
  'manager.nav.plugins': { en: 'Plugins', 'zh-CN': '插件' },
  'manager.nav.plugin-bundles': { en: 'Plugin bundles', 'zh-CN': '插件包' },
  'manager.nav.extension-points': { en: 'Extension points', 'zh-CN': '扩展点' },
  'manager.nav.routes': { en: 'Routes', 'zh-CN': '路由' },
  'manager.nav.mesh': { en: 'Nodes & devices', 'zh-CN': '节点与设备' },
  'manager.nav.mesh-topology': { en: 'Topology overview', 'zh-CN': '拓扑概览' },
  'manager.nav.marketplace': { en: 'Marketplace', 'zh-CN': '插件商店' },
  'manager.nav.about': { en: 'About CordisX', 'zh-CN': '关于 CordisX' },
  'manager.nav.group.resources': { en: 'Resources', 'zh-CN': '资源' },
  'manager.nav.group.development': { en: 'Development', 'zh-CN': '开发' },
  'manager.nav.group.collaboration': { en: 'Collaboration', 'zh-CN': '协作' },
  'manager.nav.group.external-accounts': { en: 'External connections', 'zh-CN': '外部连接' },
  'manager.nav.group.other': { en: 'Other', 'zh-CN': '其他' },
  'manager.trigger.manage': { en: 'Manage CordisX plugins', 'zh-CN': '管理 CordisX 插件' },
  'manager.close': { en: 'Close CordisX Manager', 'zh-CN': '关闭 CordisX 管理器' },
  'manager.dialog': { en: 'CordisX Plugin Manager', 'zh-CN': 'CordisX 插件管理器' },
  'manager.navigation': { en: 'CordisX Manager pages', 'zh-CN': 'CordisX 管理器页面' },
  'manager.nav.search': { en: 'Search CordisX pages', 'zh-CN': '搜索 CordisX 页面' },
  'manager.nav.search-placeholder': { en: 'Search pages', 'zh-CN': '搜索页面' },
  'manager.nav.search-clear': { en: 'Clear search', 'zh-CN': '清除搜索' },
  'manager.nav.search-empty': { en: 'No matching pages', 'zh-CN': '没有匹配的页面' },
  'manager.nav.collapse': { en: 'Collapse navigation', 'zh-CN': '收起导航栏' },
  'manager.nav.expand': { en: 'Expand navigation', 'zh-CN': '展开导航栏' },
  'manager.back': { en: 'Back', 'zh-CN': '返回' },
  'manager.route.unavailable': {
    en: 'This address is unavailable. Select a page from the sidebar.',
    'zh-CN': '无法打开此地址。可以从侧栏选择可用页面。',
  },
  'manager.content.loading': { en: 'Loading page…', 'zh-CN': '正在加载页面…' },
  'manager.content.failed': { en: 'This page could not be loaded.', 'zh-CN': '无法加载此页面。' },
  'manager.collection.filters': { en: 'Filters', 'zh-CN': '筛选' },
} satisfies ProductCopyCatalog<'manager'>

export const EXTENSION_TAB_COPY = {
  'extension-tab.usage': { en: 'Usage', 'zh-CN': '使用情况' },
  'extension-tab.information': { en: 'Information', 'zh-CN': '点位信息' },
  'extension-tab.diagnostics': { en: 'Diagnostics', 'zh-CN': '诊断' },
} satisfies ProductCopyCatalog<'extension-tab'>

export const EXTENSION_COPY = {
  'extension.collection-label': { en: 'Extension points', 'zh-CN': '扩展点列表' },
  'extension.search-label': { en: 'Search extension points', 'zh-CN': '搜索 CordisX 扩展点' },
  'extension.search-placeholder': {
    en: 'Search names, descriptions, IDs, or plugins',
    'zh-CN': '搜索名称、介绍、点位 id 或插件…',
  },
  'extension.empty': { en: 'No extension points available', 'zh-CN': '当前宿主没有声明扩展点；请查看运行诊断。' },
  'extension.no-matches': { en: 'No matching extension points', 'zh-CN': '没有匹配的扩展点' },
} satisfies ProductCopyCatalog<'extension'>

export const ROUTE_COPY = {
  'routes.heading': { en: 'Routes', 'zh-CN': '路由' },
  'routes.collection-label': { en: 'Routes and pages', 'zh-CN': '路由和页面列表' },
  'routes.search-label': { en: 'Search routes and pages', 'zh-CN': '搜索 CordisX 路由和页面' },
  'routes.search-placeholder': {
    en: 'Search titles, descriptions, locations, pages, or plugins',
    'zh-CN': '搜索标题、说明、位置、页面或插件…',
  },
  'routes.empty': { en: 'No routes or pages available', 'zh-CN': '当前没有路由或页面' },
  'routes.no-matches': { en: 'No matching routes or pages', 'zh-CN': '没有匹配的路由或页面' },
  'routes.open-route': { en: 'Open route details', 'zh-CN': '打开路由详情' },
  'routes.open-page': { en: 'Open page details', 'zh-CN': '打开页面详情' },
} satisfies ProductCopyCatalog<'routes'>

export const LAUNCHER_COPY = {
  'launcher.description': {
    en: 'Manage launcher settings in cordisx.config.json.',
    'zh-CN': '启动器配置由 cordisx.config.json 管理。',
  },
} satisfies ProductCopyCatalog<'launcher'>

export const ACTION_COPY = {
  'action.view-config-docs': { en: 'View configuration docs', 'zh-CN': '查看配置文档' },
  'action.view-runtime-docs': { en: 'View runtime status docs', 'zh-CN': '查看运行状态说明' },
} satisfies ProductCopyCatalog<'action'>

export const STATUS_COPY = {
  'status.unavailable': { en: 'Currently unavailable', 'zh-CN': '当前不可用' },
  'status.file-not-found': { en: 'File not found', 'zh-CN': '文件不存在' },
  'status.no-data': { en: 'No data yet', 'zh-CN': '暂无数据' },
  'status.restart-required': { en: 'Restart required', 'zh-CN': '需要重启' },
} satisfies ProductCopyCatalog<'status'>

export const PERMISSION_COPY = {
  'permission.service-owner': { en: 'Own service', 'zh-CN': '插件自有能力' },
  'permission.service-owner-reason': {
    en: 'This plugin invokes its own active service. No user approval is required.',
    'zh-CN': '插件内部调用自己提供的服务，无需用户审批。',
  },
  'permission.certified-automatic-authorization': {
    en: 'Certified automatic authorization',
    'zh-CN': '认证自动授权',
  },
  'permission.development-authorized': { en: 'Allowed for development', 'zh-CN': '开发模式已授权' },
  'permission.development-reason': {
    en: 'Declared permissions are automatically allowed for this local development plugin.',
    'zh-CN': '此本地开发插件声明的权限已自动允许。',
  },
  'permission.required-denial': {
    en: 'Required permission. Denying it stops this plugin.',
    'zh-CN': '这是一项必需权限。拒绝后插件将停止运行。',
  },
  'permission.request-unavailable': {
    en: 'Permission service is currently unavailable.',
    'zh-CN': '权限服务当前不可用。',
  },
  'permission.read-only': { en: 'Permissions are read-only here.', 'zh-CN': '此处暂时只能查看权限。' },
  'permission.read-only-web': {
    en:
      'Permissions are read-only here. If CordisX Web is enabled, eligible Manager interface permissions can be reviewed there.',
    'zh-CN': '此处暂时只能查看权限。服务启用 CordisX Web 时，可在其中确认受支持的管理界面权限。',
  },
  'permission.review': { en: 'Review permissions', 'zh-CN': '确认权限' },
  'permission.cancel': { en: 'Cancel', 'zh-CN': '取消' },
  'permission.deny': { en: 'Deny', 'zh-CN': '拒绝' },
  'permission.allow-once': { en: 'Allow this time', 'zh-CN': '仅此次允许' },
  'permission.allow-always': { en: 'Always allow', 'zh-CN': '始终允许' },
} satisfies ProductCopyCatalog<'permission'>
