import type { MeshFleetBatchNodeEntry, MeshSystemUpdatePhase } from '../../../mesh/system-update-types.js'
import type { MeshCopyKey } from '../mesh-copy.js'

export interface MeshBatchUpdateBarProps {
  readonly t: (key: MeshCopyKey) => string
  readonly selectedCount: number
  readonly updatableCount: number
  readonly latestHostVersion: string | null
  readonly probing: boolean
  readonly updateHost: boolean
  readonly updatePlugins: boolean
  readonly running: boolean
  readonly onChangeUpdateHost: (next: boolean) => void
  readonly onChangeUpdatePlugins: (next: boolean) => void
  readonly onSelectAll: () => void
  readonly onClearSelection: () => void
  readonly onRun: () => void
  readonly onClose: () => void
}

export function meshUpdatePhaseCopyKey(phase: MeshSystemUpdatePhase): MeshCopyKey {
  switch (phase) {
    case 'queued':
      return 'mesh.update.phase.queued'
    case 'checking':
      return 'mesh.update.phase.checking'
    case 'updating-host':
      return 'mesh.update.phase.updatingHost'
    case 'updating-plugins':
      return 'mesh.update.phase.updatingPlugins'
    case 'restarting':
      return 'mesh.update.phase.restarting'
    case 'completed':
      return 'mesh.update.phase.completed'
    case 'failed':
      return 'mesh.update.phase.failed'
  }
}

export function meshUpdatePhaseTone(phase: MeshSystemUpdatePhase): 'primary' | 'success' | 'danger' {
  if (phase === 'completed') return 'success'
  if (phase === 'failed') return 'danger'
  return 'primary'
}

export function meshUpdateUnsupportedCopyKey(reason: string | undefined): MeshCopyKey {
  if (reason === 'peer-offline') return 'mesh.update.reasonOffline'
  if (reason === 'peer-upgrade-required') return 'mesh.update.reasonUpgradeRequired'
  return 'mesh.update.reasonUnreachable'
}

export function MeshNodeUpdateProgressPill({
  entry,
  t,
  onRetry,
}: {
  readonly entry: MeshFleetBatchNodeEntry
  readonly t: (key: MeshCopyKey) => string
  readonly onRetry?: (nodeId: string) => void
}) {
  return (
    <span className="cxm-update-progress-wrap" data-mesh-update-phase={entry.phase}>
      <span
        className="cxm-pill"
        data-tone={meshUpdatePhaseTone(entry.phase)}
        title={entry.error ?? undefined}
      >
        {t(meshUpdatePhaseCopyKey(entry.phase))}
      </span>
      {entry.phase === 'failed' && onRetry
        ? (
          <button
            type="button"
            className="cxm-batch-link-btn"
            data-mesh-update-retry={entry.nodeId}
            onClick={e => {
              e.stopPropagation()
              onRetry(entry.nodeId)
            }}
          >
            {t('mesh.update.retryNode')}
          </button>
        )
        : null}
    </span>
  )
}

export function MeshBatchUpdateBar({
  t,
  selectedCount,
  updatableCount,
  latestHostVersion,
  probing,
  updateHost,
  updatePlugins,
  running,
  onChangeUpdateHost,
  onChangeUpdatePlugins,
  onSelectAll,
  onClearSelection,
  onRun,
  onClose,
}: MeshBatchUpdateBarProps) {
  const canRun = selectedCount > 0 && (updateHost || updatePlugins) && !running
  return (
    <div className="cxm-batch-bar" role="region" aria-label={t('mesh.update.toggleBatch')} data-mesh-batch-bar="true">
      <div className="cxm-batch-bar-left">
        <button
          type="button"
          className="cxm-batch-link-btn"
          disabled={updatableCount === 0 || running}
          data-mesh-batch-select-all="true"
          onClick={onSelectAll}
        >
          {t('mesh.update.selectAll')}
        </button>
        <button
          type="button"
          className="cxm-batch-link-btn"
          disabled={selectedCount === 0 || running}
          onClick={onClearSelection}
        >
          {t('mesh.update.clearSelection')}
        </button>
        <span className="cxm-batch-sep" aria-hidden="true" />
        <label className="cxm-batch-check">
          <input
            type="checkbox"
            checked={updateHost}
            disabled={running}
            onChange={e =>
              onChangeUpdateHost(e.target.checked)}
          />
          <span>{t('mesh.update.includeHost')}</span>
        </label>
        <label className="cxm-batch-check">
          <input
            type="checkbox"
            checked={updatePlugins}
            disabled={running}
            onChange={e =>
              onChangeUpdatePlugins(e.target.checked)}
          />
          <span>{t('mesh.update.includePlugins')}</span>
        </label>
        {probing
          ? <span className="cxm-batch-meta">{t('mesh.update.probing')}</span>
          : latestHostVersion
          ? (
            <span className="cxm-pill" data-tone="primary">
              {`${t('mesh.update.latestPrefix')} v${latestHostVersion}`}
            </span>
          )
          : null}
      </div>
      <div className="cxm-batch-bar-right">
        <button
          type="button"
          className="cxm-batch-primary-btn"
          disabled={!canRun}
          data-mesh-batch-run="true"
          onClick={onRun}
        >
          {running
            ? t('mesh.update.running')
            : `${t('mesh.update.runSelected')} (${selectedCount} ${t('mesh.update.nodesUnit')})`}
        </button>
        <button
          type="button"
          className="cxm-batch-secondary-btn"
          onClick={onClose}
        >
          {t('mesh.update.exitBatch')}
        </button>
      </div>
    </div>
  )
}
