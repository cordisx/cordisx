import { createRoot } from 'react-dom/client'
import { ConfigProvider } from 'tdesign-react/es/config-provider/index.js'
import { HostThemeProjection } from '../host-theme.js'
import { applyManagerThemePreference, readManagerUiPreferences } from '../manager/model/ui-preferences.js'
import { AccessRequestPage } from './AccessRequestPage.js'

try {
  applyManagerThemePreference(document, readManagerUiPreferences(window.localStorage).theme)
} catch {
  // localStorage may be restricted; system color-scheme fallback remains active.
}

const mountPoint = document.getElementById('cordisx-access-request-root')
  ?? (() => {
    const el = document.createElement('div')
    el.id = 'cordisx-access-request-root'
    document.body.append(el)
    return el
  })()

mountPoint.className = 'cxr-root cxh-tdesign-root'
const theme = new HostThemeProjection(document)
const detachTheme = theme.attach(mountPoint)
const root = createRoot(mountPoint)
root.render(
  <ConfigProvider globalConfig={{}}>
    <AccessRequestPage locale={document.documentElement.lang || navigator.language || 'zh-CN'} />
  </ConfigProvider>,
)

window.addEventListener('pagehide', () => {
  root.unmount()
  detachTheme()
  theme.dispose()
}, { once: true })
