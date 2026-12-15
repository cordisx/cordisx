import { LoadingState } from '../../host-ui/BrandLoader.js'
import { productLocale } from '../../ui-copy.js'

/** Full-width theme-aware branded loading view shown while an anonymous guest share boots. */
export function GuestShareLoadingSkeleton({ locale }: { readonly locale: string }) {
  const zh = productLocale(locale) === 'zh-CN'
  return (
    <LoadingState
      variant="fullscreen"
      className="cxr-guest-share-loading"
      aria-label={zh ? '正在加载分享对话' : 'Loading shared conversation'}
      label={zh ? '正在加载分享对话…' : 'Loading shared conversation…'}
      data-manager-starting="true"
      data-manager-starting-guest="true"
    />
  )
}
