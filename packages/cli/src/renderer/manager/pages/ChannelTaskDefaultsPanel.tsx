import { useEffect, useMemo, useRef, useState } from 'react'
import type { ManagerModel } from '../../manager.js'
import { ChannelSettingsDraft } from '../../channel-settings-draft.js'
import { type ChannelTaskFormReadback, ChannelTaskSettingsForm } from '../../channel-task-settings-form.js'
import { registerChannelTaskDefaultsPanel } from '../../channel-task-defaults-review.js'
import { parseChannelTaskConfig } from '../../../launcher/channel-task-config.js'
import { HostIcon } from '../../host-ui/HostIcon.js'

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

/** The service owns Channel task settings; this Host page only presents one reviewed draft. */
export function ChannelTaskDefaultsPanel(props: {
  readonly run: NonNullable<ManagerModel['channelTaskDefaults']>
  readonly locale: string
}) {
  const root = useRef<HTMLElement | null>(null), run = useRef(props.run)
  run.current = props.run
  const draft = useMemo(() => new ChannelSettingsDraft(), [])
  const [state, setState] = useState<{ handle: object; signal: AbortSignal; initial: ChannelTaskFormReadback }>()
  const [unavailable, setUnavailable] = useState(false), [message, setMessage] = useState('')
  const zh = props.locale.startsWith('zh')
  const read = async (handle: object, signal: AbortSignal): Promise<ChannelTaskFormReadback> => {
    const [settings, catalog] = await Promise.all([
      run.current({ kind: 'config' }, handle),
      run.current({ kind: 'catalog' }, handle),
    ])
    if (signal.aborted || settings.status !== 'applied' || catalog.status !== 'applied') {
      throw new Error('CHANNEL_TASK_SETTINGS_UNAVAILABLE')
    }
    const value = object(settings.task), models = object(catalog.task)
    if (!Number.isSafeInteger(value.revision) || !Array.isArray(models.providers)) {
      throw new Error('CHANNEL_TASK_SETTINGS_UNAVAILABLE')
    }
    return {
      revision: Number(value.revision),
      config: parseChannelTaskConfig(value.config),
      providers: models.providers as ChannelTaskFormReadback['providers'],
      ...(Array.isArray(models.runtimes)
        ? { runtimes: models.runtimes as NonNullable<ChannelTaskFormReadback['runtimes']> }
        : {}),
      ...(Array.isArray(models.projects)
        ? { projects: models.projects as NonNullable<ChannelTaskFormReadback['projects']> }
        : {}),
      ...(models.projectAvailability === 'unavailable' ? { projectAvailability: 'unavailable' as const } : {}),
      ...(typeof value.globalRuntime === 'string' ? { globalRuntime: value.globalRuntime } : {}),
      ...(value.globalRuntimeStatus === 'invalid' ? { globalRuntimeUnavailable: true } : {}),
    }
  }
  useEffect(() => {
    if (!root.current) return
    const controller = new AbortController(), panel = registerChannelTaskDefaultsPanel(root.current, controller.signal)
    let active = false, initialized = false
    const refresh = async () => {
      if (active || controller.signal.aborted) return
      active = true
      try {
        const latest = await read(panel.handle, controller.signal)
        if (controller.signal.aborted) return
        if (!initialized) {
          initialized = true
          draft.initialize({ ...latest.config }, latest.revision)
          setState({ handle: panel.handle, signal: controller.signal, initial: latest })
        } else {
          const previous = draft.snapshot()
          if (latest.revision !== previous.revision) {
            if (JSON.stringify(previous.value) !== JSON.stringify(previous.baseline)) draft.markConflict()
            else draft.refresh({ ...latest.config }, latest.revision)
          }
        }
        setUnavailable(false)
      } catch {
        if (!controller.signal.aborted) setUnavailable(true)
      } finally {
        active = false
      }
    }
    void refresh()
    const timer = setInterval(() => void refresh(), 5_000)
    return () => {
      controller.abort()
      panel.close()
      clearInterval(timer)
    }
  }, [draft])
  return (
    <section ref={root} className="cxce-section cxce-channel-tasks" data-channel-task-defaults-panel="true">
      <header className="cxce-section-header">
        <div className="cxce-section-title-group">
          <span className="cxce-section-icon" aria-hidden="true">
            <HostIcon token="navigation.routes" size={14} />
          </span>
          <h2>{zh ? '频道任务设置' : 'Channel task settings'}</h2>
        </div>
      </header>
      {unavailable && (
        <p className="cxce-inline-notice" data-tone="warning" role="status">
          <HostIcon token="status.warning" size={15} />
          <span>{zh ? '频道任务设置暂不可用。' : 'Channel task settings are unavailable.'}</span>
        </p>
      )}
      {state && (
        <ChannelTaskSettingsForm
          initial={state.initial}
          locale={props.locale}
          draft={draft}
          signal={state.signal}
          reviewHandle={state.handle}
          read={() => read(state.handle, state.signal)}
          save={async (value, expectedRevision, event) => {
            const result = await run.current(
              { kind: 'save', config: parseChannelTaskConfig(value), expectedRevision },
              state.handle,
              event,
            )
            if (result.status !== 'applied') throw new Error(result.code ?? 'CHANNEL_TASK_SETTINGS_UNAVAILABLE')
            try {
              return await read(state.handle, state.signal)
            } catch {
              throw new Error('CHANNEL_TASK_RESULT_UNKNOWN')
            }
          }}
          onResult={result =>
            setMessage(
              result.status === 'applied'
                ? zh ? '频道任务设置已保存。' : 'Channel task settings saved.'
                : result.code === 'REVISION_CONFLICT'
                ? zh ? '设置已变化，请重新读取。' : 'Settings changed. Refresh.'
                : zh
                ? '无法确认设置结果，请重新读取。'
                : 'Could not confirm the result. Refresh settings.',
            )}
        />
      )}
      {message && <p className="cxce-inline-notice" role="status">{message}</p>}
    </section>
  )
}
