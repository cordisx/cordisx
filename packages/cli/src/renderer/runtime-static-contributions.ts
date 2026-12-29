import {
  manifestContributionsOf,
  type PluginManifestLocalizedStringV17,
  resolveLocalizedContributionText,
} from '../plugin-manifest-contributions-v17.js'
import type { LocalizedShortcutText, ShortcutDefinition } from '../shortcuts.js'
import type { ExtensionPointPolicyBroker } from './extension-points.js'
import type { ManagerSettingsNavigationItemSnapshot } from './manager.js'
import {
  resolveManagerSettingsNavigationPermissionReview,
  sortManagerSettingsNavigationItems,
} from './manager-settings-navigation.js'
import type { NavigationPageSnapshot, NavigationSnapshot, RouteSnapshot } from './navigation.js'
import type { PlatformPermissionSnapshot } from './platform.js'
import type { PluginController } from './runtime-shared.js'

function toLocalizedShortcutText(value: PluginManifestLocalizedStringV17): LocalizedShortcutText {
  if (typeof value === 'string') return value
  const zh = value['zh-CN'] ?? value['zh-Hans'] ?? value.zh
  const en = value['en-US'] ?? value.en
  const fallback = Object.values(value)[0]
  return Object.freeze({
    ...(zh === undefined ? {} : { 'zh-CN': zh }),
    ...(en === undefined ? {} : { 'en-US': en }),
    ...(fallback === undefined ? {} : { default: fallback }),
  })
}

/**
 * Project declarative v17 manifest `contributions.shortcuts` for active plugins into
 * Host `ShortcutDefinition` entries so Settings → Shortcuts reflects them even before
 * lazy `on-route` plugin activation. Runtime `registerShortcutDefinitions` takes precedence by id.
 */
export function projectStaticManifestShortcuts(
  controllers: readonly PluginController[],
): readonly ShortcutDefinition[] {
  const result: ShortcutDefinition[] = []
  for (const controller of controllers) {
    if (controller.status !== 'active') continue
    const contributions = manifestContributionsOf(controller.manifest)
    const declared = contributions?.shortcuts
    if (declared === undefined || declared.length === 0) continue
    const owner = controller.item.id
    const pluginLabel = controller.manifest.name || owner
    for (const item of declared) {
      const id = item.id.includes(':') ? item.id : `${owner}:${item.id}`
      result.push(Object.freeze({
        id,
        pluginId: owner,
        pluginLabel,
        scene: Object.freeze({
          id: item.scene.id,
          label: toLocalizedShortcutText(item.scene.label),
          ...(item.scene.description === undefined
            ? {}
            : { description: toLocalizedShortcutText(item.scene.description) }),
          ...(item.scene.order === undefined ? {} : { order: item.scene.order }),
        }),
        label: toLocalizedShortcutText(item.label),
        ...(item.description === undefined ? {} : { description: toLocalizedShortcutText(item.description) }),
        defaultBinding: item.defaultBinding,
        ...(item.allowedPresets === undefined ? {} : { allowedPresets: item.allowedPresets }),
        ...(item.restrictToPresets === undefined ? {} : { restrictToPresets: item.restrictToPresets }),
        ...(item.allowEmpty === undefined ? {} : { allowEmpty: item.allowEmpty }),
        ...(item.order === undefined ? {} : { order: item.order }),
      }))
    }
  }
  return Object.freeze(result)
}

export interface StaticContributionProjectionResult {
  readonly navigation: NavigationSnapshot
  readonly settingsNavigationItems: readonly ManagerSettingsNavigationItemSnapshot[]
}

/**
 * Overlay static v17 manifest `contributions` for dormant/activating controllers
 * without mutating live Cordis registries. Live registrations always take precedence
 * by qualifiedId so activation reconciles cleanly with zero duplicates or flicker.
 */
export function mergeStaticManifestContributions(input: {
  readonly controllers: readonly PluginController[]
  readonly navigation: NavigationSnapshot
  readonly settingsNavigationItems: readonly ManagerSettingsNavigationItemSnapshot[]
  readonly extensionPointBroker: ExtensionPointPolicyBroker
  readonly permissionSnapshots: readonly PlatformPermissionSnapshot[]
  readonly locale: string
}): StaticContributionProjectionResult {
  const liveRouteIds = new Set(input.navigation.routes.map(route => route.qualifiedId))
  const livePageIds = new Set(input.navigation.pages.map(page => page.qualifiedId))
  const liveNavIds = new Set(input.settingsNavigationItems.map(item => item.id))

  const staticRoutes: RouteSnapshot[] = []
  const staticPages: NavigationPageSnapshot[] = []
  const staticNavItems: ManagerSettingsNavigationItemSnapshot[] = []

  for (const controller of input.controllers) {
    if (controller.status !== 'active' || controller.activationState === 'activated') continue
    const contributions = manifestContributionsOf(controller.manifest)
    if (contributions === undefined) continue
    const owner = controller.item.id
    const navDecision = input.extensionPointBroker.decision(
      owner,
      'manager.settings.navigation-items',
      'surface',
      controller.generationView,
    )
    const contentDecision = input.extensionPointBroker.decision(
      owner,
      'manager.content',
      'outlet',
      controller.generationView,
    )

    const declaredRoutes = contributions.routes ?? []
    const navByRouteId = new Map(
      (contributions.managerNavigation ?? []).map(nav => [nav.route.id, nav] as const),
    )

    for (const route of declaredRoutes) {
      const qualifiedId = `${owner}:${route.id}`
      if (liveRouteIds.has(qualifiedId)) continue
      liveRouteIds.add(qualifiedId)
      const outlet = route.outlet ?? 'manager.content'
      const outletDecision = outlet === 'manager.content'
        ? contentDecision
        : input.extensionPointBroker.decision(owner, outlet, 'outlet', controller.generationView)
      const matchingNav = navByRouteId.get(route.id)
      const title = route.title !== undefined
        ? resolveLocalizedContributionText(route.title, input.locale)
        : matchingNav !== undefined
        ? resolveLocalizedContributionText(matchingNav.title, input.locale)
        : route.id
      const pageId = route.page ?? route.id
      staticRoutes.push(Object.freeze({
        owner,
        id: route.id,
        qualifiedId,
        definition: Object.freeze({
          id: route.id,
          path: route.path,
          outlet,
          page: pageId,
          title: Object.freeze({ key: `static.route.${route.id}.title`, fallback: title }),
        }),
        productMetadata: Object.freeze({
          title,
          description: '',
          diagnostics: Object.freeze([]),
        }),
        valid: true,
        authorized: outletDecision.authorized,
        pointPolicy: outletDecision.policy,
        effectivePointPolicy: outletDecision.effectivePolicy,
        ...(outletDecision.reason === undefined ? {} : { pointPolicyReason: outletDecision.reason }),
      }))

      const qualifiedPageId = pageId.includes(':') ? pageId : `${owner}:${pageId}`
      if (!livePageIds.has(qualifiedPageId)) {
        livePageIds.add(qualifiedPageId)
        const pageTitle = matchingNav !== undefined
          ? resolveLocalizedContributionText(matchingNav.pageTitle ?? matchingNav.title, input.locale)
          : title
        staticPages.push(Object.freeze({
          owner,
          id: pageId,
          qualifiedId: qualifiedPageId,
          metadata: Object.freeze({
            id: pageId,
            title: Object.freeze({ key: `static.page.${pageId}.title`, fallback: pageTitle }),
            ...(matchingNav?.icon === undefined ? {} : { icon: matchingNav.icon }),
            ...(matchingNav?.contentInset === undefined ? {} : { contentInset: matchingNav.contentInset }),
          }),
          productMetadata: Object.freeze({
            title: pageTitle,
            description: '',
            diagnostics: Object.freeze([]),
          }),
        }))
      }
    }

    for (const nav of contributions.managerNavigation ?? []) {
      const qualifiedId = `${owner}:${nav.id}`
      if (liveNavIds.has(qualifiedId)) continue
      const matchingRoute = declaredRoutes.find(route => route.id === nav.route.id)
      const routeOutlet = matchingRoute?.outlet ?? 'manager.content'
      if (routeOutlet !== 'manager.content') continue

      const routeSurface = {
        owner,
        authorized: contentDecision.authorized,
        ...(contentDecision.reason === undefined ? {} : { pointPolicyReason: contentDecision.reason }),
      }
      const navSurface = {
        owner,
        authorized: navDecision.authorized,
        ...(navDecision.reason === undefined ? {} : { pointPolicyReason: navDecision.reason }),
      }
      const permissionReview = resolveManagerSettingsNavigationPermissionReview(
        navSurface,
        routeSurface,
        input.permissionSnapshots,
      )
      if (!permissionReview && (!navDecision.authorized || !contentDecision.authorized)) continue

      // Ensure a static route exists for nav.route.id so browser-route address resolution works before activation.
      const qualifiedRouteId = `${owner}:${nav.route.id}`
      if (!liveRouteIds.has(qualifiedRouteId)) {
        liveRouteIds.add(qualifiedRouteId)
        const navTitle = resolveLocalizedContributionText(nav.title, input.locale)
        staticRoutes.push(Object.freeze({
          owner,
          id: nav.route.id,
          qualifiedId: qualifiedRouteId,
          definition: Object.freeze({
            id: nav.route.id,
            path: `/manager/extensions/${owner}/${nav.route.id}`,
            outlet: 'manager.content' as const,
            page: nav.route.id,
            title: Object.freeze({ key: `static.route.${nav.route.id}.title`, fallback: navTitle }),
          }),
          productMetadata: Object.freeze({
            title: navTitle,
            description: '',
            diagnostics: Object.freeze([]),
          }),
          valid: true,
          authorized: contentDecision.authorized,
          pointPolicy: contentDecision.policy,
          effectivePointPolicy: contentDecision.effectivePolicy,
          ...(contentDecision.reason === undefined ? {} : { pointPolicyReason: contentDecision.reason }),
        }))
      }

      liveNavIds.add(qualifiedId)
      const title = resolveLocalizedContributionText(nav.title, input.locale)
      const pageTitle = resolveLocalizedContributionText(nav.pageTitle ?? nav.title, input.locale)
      const settingsGroup = nav.settingsGroup === undefined
        ? undefined
        : resolveLocalizedContributionText(nav.settingsGroup, input.locale)
      staticNavItems.push(Object.freeze({
        id: qualifiedId,
        owner,
        group: nav.group ?? 'after-settings',
        navigationGroup: nav.navigationGroup ?? 'other',
        ...(nav.placement === undefined ? {} : { placement: nav.placement }),
        ...(settingsGroup === undefined ? {} : { settingsGroup }),
        order: nav.order ?? 0,
        title,
        description: '',
        pageTitle,
        pageDescription: '',
        icon: nav.icon ?? 'host:plugins',
        disabled: false,
        route: nav.route,
        ...(permissionReview === undefined ? {} : { permissionReview }),
      }))
    }
  }

  if (staticRoutes.length === 0 && staticPages.length === 0 && staticNavItems.length === 0) {
    return {
      navigation: input.navigation,
      settingsNavigationItems: input.settingsNavigationItems,
    }
  }

  return {
    navigation: {
      routes: [...input.navigation.routes, ...staticRoutes],
      pages: [...input.navigation.pages, ...staticPages],
      outlets: input.navigation.outlets,
    },
    settingsNavigationItems: sortManagerSettingsNavigationItems([
      ...input.settingsNavigationItems,
      ...staticNavItems,
    ]),
  }
}
