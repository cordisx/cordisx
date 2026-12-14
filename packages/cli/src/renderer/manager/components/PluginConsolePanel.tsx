import { EmptyState } from '../../host-ui/EmptyState.js'
import { useMemo, useState, useSyncExternalStore } from 'react'
import type { CordisXPluginConsoleEntryV1, CordisXPluginConsolePageV1 } from '../../../contracts.js'
import type { ManagerModel } from '../../manager.js'
import { managerCopy } from '../../ui-copy.js'
import { ActionGroup } from '../../host-ui/ActionGroup.js'
import { IconButton } from '../../host-ui/IconButton.js'
import { MoreMenu } from '../../host-ui/MoreMenu.js'
import { SelectField } from '../../host-ui/SelectField.js'
import { SearchField } from '../../host-ui/SearchField.js'
import { useAutoFollow } from '../../host-ui/useAutoFollow.js'
import { createPluginConsoleStore } from '../model/console-store.js'

export { PLUGIN_CONSOLE_REACT_STYLES } from './PluginConsolePanel.styles.js'

export interface PluginConsolePanelProps {
  readonly model: ManagerModel
  readonly pluginId: string
  readonly pluginSource: string
  readonly locale: string
}

function fallbackPage(pluginId: string, source: string): CordisXPluginConsolePageV1 {
  return {
    contract: 'cordisx.plugin-console-page/v1',
    schemaVersion: 1,
    plugin: { source, pluginId },
    generation: 'manager-unavailable',
    generatedAt: Date.now(),
    partialObservability: true,
    entries: [],
  }
}

function copyText(entry: CordisXPluginConsoleEntryV1): string {
  const metadata = [new Date(entry.time).toISOString(), entry.method, entry.source, entry.kind, entry.correlationId]
    .filter((value): value is string => value !== undefined)
    .join(' · ')
  return `${metadata}\n${entry.message}${
    entry.args.length === 0 ? '' : `\n${entry.args.map(argument => argument.preview).join(' ')}`
  }`
}

async function writeClipboard(value: string): Promise<void> {
  if (navigator.clipboard !== undefined) await navigator.clipboard.writeText(value)
}

function exportLogs(pluginId: string, page: CordisXPluginConsolePageV1): void {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify({ ...page, exportedAt: new Date().toISOString() }, null, 2)], {
      type: 'application/json',
    }),
  )
  const link = document.createElement('a')
  link.href = url
  link.download = `${pluginId}-logs.json`
  link.hidden = true
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 0)
}

export function PluginConsolePanel({ model, pluginId, pluginSource, locale }: PluginConsolePanelProps) {
  const store = useMemo(() => createPluginConsoleStore(model, pluginId, fallbackPage(pluginId, pluginSource)), [
    model,
    pluginId,
    pluginSource,
  ])
  const livePage = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const [pausedPage, setPausedPage] = useState<CordisXPluginConsolePageV1>()
  const [query, setQuery] = useState('')
  const [method, setMethod] = useState('all')
  const [kind, setKind] = useState('all')
  const [source, setSource] = useState('all')
  const [selectedId, setSelectedId] = useState<string>()
  const page = pausedPage ?? livePage
  const sources = useMemo(() => [...new Set(page.entries.map(entry => entry.source))].sort(), [page])
  const normalizedQuery = query.trim().toLocaleLowerCase()
  const entries = page.entries.filter(entry => (
    (method === 'all' || entry.method === method)
    && (kind === 'all' || kind === 'host-api' && (entry.kind === 'invocation' || entry.kind === 'permission')
      || entry.kind === kind)
    && (source === 'all' || entry.source === source)
    && (normalizedQuery === ''
      || `${entry.message} ${entry.source} ${entry.correlationId ?? ''} ${
        entry.args.map(argument => argument.preview).join(' ')
      }`.toLocaleLowerCase().includes(normalizedQuery))
  ))
  const selected = entries.find(entry => entry.entryId === selectedId)
  const follow = useAutoFollow<HTMLDivElement>(entries.length)
  const all = managerCopy(locale, 'console.all')
  const options = (values: readonly string[]) => values.map(value => ({ value, label: value === 'all' ? all : value }))
  const selectRelative = (offset: number) => {
    if (entries.length === 0) return
    const current = entries.findIndex(entry => entry.entryId === selectedId)
    const next = Math.max(
      0,
      Math.min(entries.length - 1, (current < 0 ? (offset > 0 ? -1 : entries.length) : current) + offset),
    )
    setSelectedId(entries[next]?.entryId)
  }

  return (
    <div
      className="cxm-tab-panel cxm-console-panel"
      role="tabpanel"
      aria-label={managerCopy(locale, 'plugin-tab.logs')}
    >
      <div className="cxm-console-controls">
        <SearchField
          clearLabel={locale.startsWith('zh') ? '清除搜索' : 'Clear search'}
          value={query}
          placeholder={managerCopy(locale, 'console.search-placeholder')}
          aria-label={managerCopy(locale, 'console.search-placeholder')}
          onChange={setQuery}
        />
        <div className="cxm-console-filters">
          <SelectField
            label={managerCopy(locale, 'console.level')}
            icon="configuration"
            value={method}
            options={options(['all', 'debug', 'log', 'info', 'warn', 'error'])}
            onChange={setMethod}
          />
          <SelectField
            label={managerCopy(locale, 'console.kind')}
            icon="contributions"
            value={kind}
            options={options(['all', 'host-api', 'console', 'lifecycle', 'diagnostic'])}
            onChange={setKind}
          />
          <SelectField
            className="cxm-console-source"
            label={managerCopy(locale, 'console.source')}
            icon="routes"
            value={source}
            options={options(['all', ...sources])}
            onChange={setSource}
          />
        </div>
        <ActionGroup
          className="cxm-console-action-toolbar"
          role="toolbar"
          label={managerCopy(locale, 'console.toolbar')}
        >
          <IconButton
            icon={pausedPage === undefined ? 'console-pause' : 'console-resume'}
            label={managerCopy(locale, pausedPage === undefined ? 'console.pause' : 'console.resume')}
            aria-pressed={pausedPage !== undefined}
            onClick={() => setPausedPage(value => value === undefined ? livePage : undefined)}
          />
          <IconButton
            icon="console-clear"
            label={managerCopy(locale, 'console.clear')}
            description={managerCopy(locale, 'console.irreversible')}
            disabled={page.entries.length === 0}
            onClick={() => {
              model.clearPluginConsole?.(pluginId)
              setSelectedId(undefined)
              setPausedPage(undefined)
            }}
          />
          <MoreMenu
            label={managerCopy(locale, 'console.toolbar')}
            items={[
              {
                id: 'copy',
                label: managerCopy(locale, 'console.copy'),
                icon: 'console-copy',
                disabled: selected === undefined,
                onSelect: () => {
                  if (selected !== undefined) void writeClipboard(copyText(selected))
                },
              },
              {
                id: 'export',
                label: managerCopy(locale, 'console.export'),
                icon: 'console-export',
                disabled: page.entries.length === 0,
                onSelect: () => exportLogs(pluginId, page),
              },
            ]}
          />
        </ActionGroup>
      </div>
      <div className="cxm-console-workspace" data-inspector={selected === undefined ? undefined : 'true'}>
        <div className="cxm-console-body">
          <div
            ref={follow.ref}
            className="cxm-console-frame cxm-console-luna luna-console"
            data-plugin-console={pluginId}
            tabIndex={0}
            aria-label="插件控制台正文；使用上下方向键选择记录"
            onScroll={follow.onScroll}
            onKeyDown={event => {
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault()
                selectRelative(event.key === 'ArrowDown' ? 1 : -1)
              }
              if ((event.metaKey || event.ctrlKey) && event.key.toLocaleLowerCase() === 'c' && selected !== undefined) {
                event.preventDefault()
                void writeClipboard(copyText(selected))
              }
            }}
          >
            {entries.length === 0
              ? (
                <EmptyState
                  icon="plugins"
                  family="plugins"
                  presentation="compact"
                  state={page.entries.length === 0 ? 'empty' : 'search'}
                  title={page.entries.length === 0
                    ? managerCopy(locale, 'console.empty')
                    : managerCopy(locale, 'console.no-matches')}
                />
              )
              : entries.map(entry => (
                <button
                  key={entry.entryId}
                  type="button"
                  className="cxm-console-row luna-console-log-container"
                  data-console-entry={entry.entryId}
                  data-method={entry.method}
                  data-source={entry.source}
                  aria-selected={entry.entryId === selectedId}
                  title={`${new Date(entry.time).toISOString()} · ${entry.source} · ${entry.kind}`}
                  onClick={() => setSelectedId(entry.entryId)}
                >
                  {entry.message}
                </button>
              ))}
          </div>
        </div>
        {selected !== undefined && (
          <aside className="cxm-console-inspector" data-console-detail={selected.entryId}>
            <div className="cxm-console-inspector-head">
              <span>{managerCopy(locale, 'console.entry-details')}</span>
              <IconButton
                icon="close"
                label={managerCopy(locale, 'console.close-details')}
                onClick={() => setSelectedId(undefined)}
              />
            </div>
            <dl className="cxm-console-inspector-grid">
              {[
                [managerCopy(locale, 'console.field.timestamp'), new Date(selected.time).toISOString()],
                [managerCopy(locale, 'console.field.source'), selected.source],
                [managerCopy(locale, 'console.field.kind'), selected.kind],
                [managerCopy(locale, 'console.field.correlation'), selected.correlationId],
                [managerCopy(locale, 'console.field.status'), selected.status],
                [
                  managerCopy(locale, 'console.field.duration'),
                  selected.durationMs === undefined ? undefined : `${selected.durationMs.toFixed(1)}ms`,
                ],
              ].filter((item): item is [string, string] => item[1] !== undefined).map(([label, value]) => (
                <span key={label}>
                  <dt>{label}</dt>
                  <dd>{value}</dd>
                </span>
              ))}
            </dl>
          </aside>
        )}
      </div>
    </div>
  )
}
