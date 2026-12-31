import { fetchMarketplaceFeed } from '../launcher/marketplace.js'
import { marketplacePluginIdentity, parseMarketplaceFeed } from '../renderer/marketplace.js'
import type { MarketplaceCatalogPlugin } from '../renderer/marketplace-types.js'
import type {
  PluginManagementCatalogDetail,
  PluginManagementCatalogQuery,
  PluginManagementCatalogSnapshot,
  PluginManagementCatalogSourceStatus,
  PluginManagementCatalogSummary,
} from './contracts.js'
import { loadPluginManagementConfig, type PluginManagementPersistenceOptions } from './persistence.js'

export interface TrustedMarketplaceAuthority {
  refresh(): Promise<unknown>
  enabledFeedTexts(): readonly Readonly<{ root: string; generatedAt: string; feedText: string }>[]
}

export interface PluginManagementCatalogOptions extends PluginManagementPersistenceOptions {
  readonly trustedAuthority?: TrustedMarketplaceAuthority
}

export interface PluginManagementCatalog {
  refresh(sourceUrl?: string): Promise<PluginManagementCatalogSnapshot>
  query(query?: PluginManagementCatalogQuery): Promise<readonly PluginManagementCatalogSummary[]>
  pluginInfo(query: { readonly pluginId: string; readonly sourceUrl?: string; readonly version?: string }): Promise<
    PluginManagementCatalogDetail | undefined
  >
  invalidate(): void
}

function hiddenKey(identity: { readonly sourceUrl: string; readonly pluginId: string }): string {
  return `${identity.sourceUrl}\n${identity.pluginId}`
}

function catalogDetail(
  plugin: MarketplaceCatalogPlugin,
  sourceUrl: string,
  hidden: boolean,
): PluginManagementCatalogDetail {
  return {
    identity: { sourceUrl, pluginId: plugin.id },
    schemaVersion: plugin.schemaVersion,
    canonicalSource: plugin.source,
    version: plugin.version,
    name: plugin.name,
    description: plugin.description,
    authors: plugin.authors.map(author => author.name),
    keywords: plugin.keywords,
    hidden,
    installable: plugin.artifact !== undefined,
    ...(plugin.homepage === undefined ? {} : { homepage: plugin.homepage }),
    license: plugin.license,
    ...(plugin.artifact === undefined ? {} : { artifact: plugin.artifact }),
  }
}

function matchesCatalogQuery(plugin: PluginManagementCatalogDetail, query: PluginManagementCatalogQuery): boolean {
  if (query.sourceUrl !== undefined && plugin.identity.sourceUrl !== new URL(query.sourceUrl).href) return false
  if (query.version !== undefined && plugin.version !== query.version) return false
  if (query.includeHidden !== true && plugin.hidden) return false
  const text = query.query?.trim().toLocaleLowerCase()
  if (text === undefined || text === '') return true
  return [
    plugin.identity.pluginId,
    plugin.name,
    plugin.description,
    plugin.canonicalSource,
    plugin.identity.sourceUrl,
    ...plugin.authors,
    ...plugin.keywords,
  ].some(value => value.toLocaleLowerCase().includes(text))
}

export function createPluginManagementCatalog(
  options: PluginManagementCatalogOptions,
): PluginManagementCatalog {
  const { trustedAuthority } = options
  let details: readonly PluginManagementCatalogDetail[] = []
  let fullyLoaded = false
  let fullRefreshInFlight: Promise<PluginManagementCatalogSnapshot> | undefined
  const loadedSources = new Set<string>()
  const sourceRefreshInFlight = new Map<string, Promise<PluginManagementCatalogSnapshot>>()

  const runRefresh = async (sourceUrl?: string): Promise<PluginManagementCatalogSnapshot> => {
    const management = await loadPluginManagementConfig(options)
    const targetUrl = sourceUrl === undefined ? undefined : new URL(sourceUrl).href
    const selectedSources = targetUrl === undefined
      ? management.sources
      : management.sources.filter(source => source.url === targetUrl)
    if (targetUrl !== undefined && selectedSources.length === 0) {
      throw new Error('Marketplace source does not exist.')
    }
    const hidden = new Set(management.hiddenCatalogEntries.map(hiddenKey))
    const trustedFeedTexts = new Map<string, string>()
    if (trustedAuthority !== undefined && selectedSources.some(source => source.enabled && source.trusted)) {
      await trustedAuthority.refresh().catch(() => undefined)
      for (const entry of trustedAuthority.enabledFeedTexts()) {
        trustedFeedTexts.set(entry.root, entry.feedText)
      }
    }
    const sourceResults = await Promise.all(selectedSources.map(async source => {
      if (!source.enabled) {
        return {
          status: { url: source.url, enabled: false, status: 'disabled' } as PluginManagementCatalogSourceStatus,
          items: [] as Array<{ identity: string; detail: PluginManagementCatalogDetail }>,
        }
      }
      try {
        const verifiedText = source.trusted ? trustedFeedTexts.get(source.url) : undefined
        const responseText = verifiedText ?? await (async () => {
          const response = await fetchMarketplaceFeed(source.url, AbortSignal.timeout(5_000))
          if (response.status < 200 || response.status >= 300) {
            throw new Error(`Marketplace feed returned HTTP ${response.status}`)
          }
          return response.text
        })()
        const feed = parseMarketplaceFeed(JSON.parse(responseText) as unknown, {
          feedUrl: source.url,
          trustedRoots: [],
        })
        const items = feed.plugins.map(plugin => {
          const identity = marketplacePluginIdentity(plugin.source, plugin.id)
          return {
            identity,
            detail: catalogDetail(
              {
                ...plugin,
                identity,
                feedUrl: source.url,
                feedName: feed.name,
                feedFallbackLocale: feed.fallbackLocale,
                feedLocalizations: feed.localizations,
                feedHomepage: feed.homepage,
              },
              source.url,
              hidden.has(hiddenKey({ sourceUrl: source.url, pluginId: plugin.id })),
            ),
          }
        })
        return {
          status: {
            url: source.url,
            enabled: true,
            status: 'loaded',
            pluginCount: items.length,
          } as PluginManagementCatalogSourceStatus,
          items,
        }
      } catch (error) {
        return {
          status: {
            url: source.url,
            enabled: true,
            status: 'failed',
            error: error instanceof Error ? error.message : String(error),
          } as PluginManagementCatalogSourceStatus,
          items: [] as Array<{ identity: string; detail: PluginManagementCatalogDetail }>,
        }
      }
    }))
    const statuses: PluginManagementCatalogSourceStatus[] = []
    const nextDetails: PluginManagementCatalogDetail[] = []
    const seen = new Set<string>()
    for (const res of sourceResults) {
      let addedCount = 0
      for (const { identity, detail } of res.items) {
        if (seen.has(identity)) continue
        seen.add(identity)
        addedCount += 1
        nextDetails.push(detail)
      }
      statuses.push(res.status.status === 'loaded' ? { ...res.status, pluginCount: addedCount } : res.status)
    }
    if (targetUrl === undefined) {
      details = nextDetails
      fullyLoaded = true
      loadedSources.clear()
      for (const source of management.sources) loadedSources.add(source.url)
    } else {
      details = [
        ...details.filter(plugin => plugin.identity.sourceUrl !== targetUrl),
        ...nextDetails,
      ]
      loadedSources.add(targetUrl)
    }
    return {
      refreshedAt: new Date().toISOString(),
      sources: statuses,
      plugins: nextDetails,
    }
  }

  const refresh = async (sourceUrl?: string): Promise<PluginManagementCatalogSnapshot> => {
    if (sourceUrl === undefined) {
      if (fullRefreshInFlight !== undefined) return await fullRefreshInFlight
      const task = runRefresh().finally(() => {
        if (fullRefreshInFlight === task) fullRefreshInFlight = undefined
      })
      fullRefreshInFlight = task
      return await task
    }
    const canonical = new URL(sourceUrl).href
    const existing = sourceRefreshInFlight.get(canonical)
    if (existing !== undefined) return await existing
    const task = runRefresh(canonical).finally(() => {
      if (sourceRefreshInFlight.get(canonical) === task) sourceRefreshInFlight.delete(canonical)
    })
    sourceRefreshInFlight.set(canonical, task)
    return await task
  }

  const ensure = async (sourceUrl?: string): Promise<void> => {
    if (fullyLoaded) return
    if (sourceUrl !== undefined) {
      const canonical = new URL(sourceUrl).href
      if (!loadedSources.has(canonical)) await refresh(canonical)
      return
    }
    await refresh()
  }

  return {
    refresh,
    async query(query = {}) {
      await ensure(query.sourceUrl)
      return details.filter(plugin => matchesCatalogQuery(plugin, query))
    },
    async pluginInfo(query) {
      await ensure(query.sourceUrl)
      const matches = details.filter(plugin =>
        plugin.identity.pluginId === query.pluginId
        && (query.sourceUrl === undefined || plugin.identity.sourceUrl === new URL(query.sourceUrl).href)
        && (query.version === undefined || plugin.version === query.version)
      )
      if (matches.length > 1) throw new Error('Marketplace plugin selection is ambiguous; specify sourceUrl.')
      return matches[0]
    },
    invalidate() {
      details = []
      fullyLoaded = false
      loadedSources.clear()
    },
  }
}
