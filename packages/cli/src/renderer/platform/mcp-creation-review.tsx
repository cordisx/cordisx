import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { CordisXCreationSettingsV1, HostMcpReviewEntry } from '../../platform-creation-settings.js'
import { HostDialog, HostDialogAction } from '../host-ui/HostDialog.js'

type Selection = Pick<CordisXCreationSettingsV1, 'disableMcp' | 'disableTools'>
type Review = {
  plugin: string
  source: string
  target: string
  servers: readonly HostMcpReviewEntry[]
  resolve: (selection?: Selection) => void
}
function ChooseRestrictions({ plugin, source, target, servers, resolve }: Review) {
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const zh = document.documentElement.lang.startsWith('zh')
  const keys = (server: string, tool?: string) => JSON.stringify([server, tool ?? null])
  const toggle = (key: string) =>
    setSelected(old => {
      const next = new Set(old)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  function finish() {
    const disabled = servers.filter(s => selected.has(keys(s.name))).map(s => s.name)
    const tools = servers.filter(s => !disabled.includes(s.name)).flatMap(s => {
      const entries = s.tools.filter(t => selected.has(keys(s.name, t)))
      return entries.length ? [{ server: s.name, tools: entries }] : []
    })
    resolve({ ...(disabled.length ? { disableMcp: disabled } : {}), ...(tools.length ? { disableTools: tools } : {}) })
  }
  return (
    <HostDialog
      open
      width="medium"
      title={zh ? '限制新会话的 MCP 工具' : 'Restrict MCP tools in the new chat'}
      description={zh
        ? '勾选要禁用的服务或工具。内置工具和执行审批沿用原策略。'
        : 'Select servers or tools to disable. Built-in tools and execution approvals retain their current policy.'}
      onClose={() => resolve()}
      actions={
        <>
          <HostDialogAction onClick={() => resolve()}>{zh ? '取消' : 'Cancel'}</HostDialogAction>
          <HostDialogAction
            variant="primary"
            disabled={!selected.size}
            onClick={e => {
              if (e.nativeEvent.isTrusted) finish()
            }}
          >
            {zh ? '应用限制并创建' : 'Apply restrictions and create'}
          </HostDialogAction>
        </>
      }
    >
      <p>{plugin} · {source}</p>
      <p>{target}</p>
      {servers.filter(s => !s.disabled).map(s => (
        <fieldset key={s.name}>
          <legend>
            {s.name} · {s.transport === 'http'
              ? 'HTTP'
              : s.transport === 'stdio'
              ? 'stdio'
              : zh
              ? '传输方式未知'
              : 'Unknown transport'}
          </legend>
          <label>
            <input type="checkbox" checked={selected.has(keys(s.name))} onChange={() => toggle(keys(s.name))} />
            {zh ? '禁用整个服务' : 'Disable entire server'}
          </label>
          {s.tools.map(t => (
            <div key={t}>
              <label>
                <input
                  type="checkbox"
                  disabled={selected.has(keys(s.name))}
                  checked={selected.has(keys(s.name, t))}
                  onChange={() => toggle(keys(s.name, t))}
                />
                {t}
              </label>
            </div>
          ))}
        </fieldset>
      ))}
    </HostDialog>
  )
}
export function reviewCreationMcp(input: Omit<Review, 'resolve'>, signal: AbortSignal): Promise<Selection | undefined> {
  if (signal.aborted || !input.servers.some(s => !s.disabled)) return Promise.resolve(undefined)
  const node = document.createElement('div')
  document.body.append(node)
  const root = createRoot(node)
  return new Promise(resolve => {
    let closed = false
    const done = (value?: Selection) => {
      if (closed) return
      closed = true
      signal.removeEventListener('abort', abort)
      clearTimeout(timer)
      root.unmount()
      node.remove()
      resolve(value)
    }
    const abort = () => done()
    const timer = setTimeout(abort, 120000)
    signal.addEventListener('abort', abort, { once: true })
    root.render(<ChooseRestrictions {...input} resolve={done} />)
  })
}
