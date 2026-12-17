import { useCallback, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import { Input } from 'tdesign-react/es/input/index.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { meshCopy, type MeshCopyKey } from '../mesh-copy.js'

const MAX_PROBE_PORTS = 32
const PORT_TOKEN_RE = /^\d{1,5}$/u

function parseClientProbePorts(raw: string): readonly number[] | null {
  const tokens = raw
    .trim()
    .split(/[\s,;，、]+/u)
    .filter(Boolean)
  if (tokens.length === 0) return []
  const parsed: number[] = []
  const seen = new Set<number>()
  for (const token of tokens) {
    if (!PORT_TOKEN_RE.test(token)) return null
    const value = Number.parseInt(token, 10)
    if (!Number.isSafeInteger(value) || value < 1 || value > 65_535) return null
    if (!seen.has(value)) {
      seen.add(value)
      parsed.push(value)
    }
  }
  return parsed
}

export interface MeshSshProbePortsBarProps {
  readonly locale: string
  readonly ports: readonly number[]
  readonly busy?: boolean
  readonly onSavePorts: (nextPorts: readonly number[]) => Promise<boolean>
}

/**
 * Compact multi-port custom probe bar for `MeshAddNodePage` (`自动发现（SSH）`).
 * Renders saved ports as removable chips plus an inline TDesign Input accepting
 * single or comma/space-separated TCP ports with real-time persistence.
 */
export function MeshSshProbePortsBar({
  locale,
  ports,
  busy = false,
  onSavePorts,
}: MeshSshProbePortsBarProps) {
  const t = useCallback((key: MeshCopyKey) => meshCopy(locale, key), [locale])
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [validationError, setValidationError] = useState<string | null>(null)

  const handleAddPorts = useCallback(async () => {
    const trimmed = draft.trim()
    if (!trimmed) return
    const parsed = parseClientProbePorts(trimmed)
    if (!parsed || parsed.length === 0) {
      setValidationError(t('mesh.add.probePortsInvalid'))
      return
    }
    const nextPorts: number[] = [...ports]
    for (const port of parsed) {
      if (!nextPorts.includes(port)) nextPorts.push(port)
    }
    if (nextPorts.length > MAX_PROBE_PORTS) {
      setValidationError(t('mesh.add.probePortsInvalid'))
      return
    }
    setValidationError(null)
    if (nextPorts.length === ports.length) {
      setDraft('')
      return
    }
    setSaving(true)
    try {
      const ok = await onSavePorts(nextPorts)
      if (ok) setDraft('')
    } finally {
      setSaving(false)
    }
  }, [draft, onSavePorts, ports, t])

  const handleRemovePort = useCallback(async (portToRemove: number) => {
    const nextPorts = ports.filter(port => port !== portToRemove)
    setValidationError(null)
    setSaving(true)
    try {
      await onSavePorts(nextPorts)
    } finally {
      setSaving(false)
    }
  }, [onSavePorts, ports])

  const isDisabled = saving || busy

  return (
    <div className="cxm-probe-ports-bar" data-mesh-ssh-probe-ports-bar="true">
      <div className="cxm-probe-ports-head">
        <div className="cxm-probe-ports-label">
          <HostIcon token="host:globe" surfaceToken="host:globe" size={14} />
          <span>{t('mesh.add.probePortsLabel')}</span>
        </div>
        <div className="cxm-probe-ports-input-row">
          <Input
            className="cxm-probe-ports-input"
            size="small"
            value={draft}
            disabled={isDisabled}
            placeholder={t('mesh.add.probePortsPlaceholder')}
            aria-label={t('mesh.add.probePortsLabel')}
            data-mesh-probe-ports-input="true"
            onChange={value => {
              setDraft(String(value ?? ''))
              if (validationError) setValidationError(null)
            }}
            onEnter={() => void handleAddPorts()}
          />
          <Button
            size="small"
            variant="outline"
            loading={saving}
            disabled={isDisabled || !draft.trim()}
            icon={<HostIcon token="host:new" surfaceToken="host:new" size={13} />}
            data-mesh-probe-ports-add="true"
            onClick={() => void handleAddPorts()}
          >
            {t('mesh.add.probePortsAdd')}
          </Button>
        </div>
      </div>

      {ports.length > 0
        ? (
          <div className="cxm-probe-ports-chips" role="list" data-mesh-probe-ports-list="true">
            {ports.map(port => (
              <span
                key={port}
                className="cxm-probe-port-chip"
                role="listitem"
                data-mesh-probe-port-chip={String(port)}
              >
                <span className="cxm-probe-port-value">{String(port)}</span>
                <Button
                  className="cxm-probe-port-remove"
                  size="small"
                  variant="text"
                  shape="square"
                  disabled={isDisabled}
                  aria-label={`${t('mesh.add.probePortsRemoveLabel')} ${port}`}
                  data-mesh-probe-port-remove={String(port)}
                  onClick={() => void handleRemovePort(port)}
                >
                  ×
                </Button>
              </span>
            ))}
          </div>
        )
        : <span className="cxm-probe-ports-hint">{t('mesh.add.probePortsEmptyHint')}</span>}

      {validationError
        ? (
          <span className="cxm-probe-ports-error" role="alert" data-mesh-probe-ports-error="true">
            {validationError}
          </span>
        )
        : null}
    </div>
  )
}
