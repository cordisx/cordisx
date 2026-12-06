import { nativeMainDocumentUrl } from '../native-main-document.js'
import { notificationCenterForDocument } from './notifications/host.js'

const PRIMARY_CODEX_DOCUMENT_URL = 'app://-/index.html'

/** A usable native fallback must not look like a successful CordisX takeover. */
export function reportNativeModelSelectionUnavailable(
  document: Document,
  locale: string,
  state: Readonly<{
    compatibility?: 'unsupported' | undefined
    hasCommandChannel: boolean
  }>,
): () => void {
  const href = document.location?.href
  if (!href) return () => {}
  const unsupported = state.compatibility === 'unsupported'
  const eligible = unsupported
    ? nativeMainDocumentUrl(href)
    : href === PRIMARY_CODEX_DOCUMENT_URL && state.hasCommandChannel
  if (!eligible) return () => {}
  let disposed = false
  const owner = notificationCenterForDocument(document)?.bind({
    key: 'host/native-model-selection',
    pluginId: 'cordisx',
    active: () => !disposed,
    presentation: () => ({ name: 'CordisX' }),
  })
  const chinese = locale.toLowerCase().startsWith('zh')
  owner?.api.show({
    kind: 'native.model-selection.unavailable',
    type: 'warning',
    ...(unsupported
      ? chinese
        ? {
          message: '此桌面版本的模型服务商切换不兼容',
          description:
            '本窗口的 Codex 原生模型选择仍可使用。可在 CordisX 模型服务页查看已配置的服务。安装兼容版本后才可在本窗口切换。',
        }
        : {
          message: 'Model provider switching is incompatible with this desktop version',
          description:
            'The native Codex model selector remains available. View configured services on the CordisX Model Services page. Install a compatible version to switch from this window.',
        }
      : chinese
      ? {
        message: '增强模型切换暂不可用',
        description: '当前窗口保留 Codex 原生选择器和已有模型配置。连接管理仍可使用；当前窗口的增强切换需要更新适配。',
      }
      : {
        message: 'Enhanced model switching is unavailable',
        description:
          'This window retains the native Codex selector and existing model configuration. Connection management remains available; enhanced switching needs an adapter update.',
      }),
  })
  return () => {
    if (disposed) return
    disposed = true
    owner?.dispose()
  }
}
