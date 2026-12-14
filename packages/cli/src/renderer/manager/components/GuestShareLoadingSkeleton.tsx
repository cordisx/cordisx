import { productLocale } from '../../ui-copy.js'

/** Full-width theme-aware skeleton shown while an anonymous guest share boots. */
export function GuestShareLoadingSkeleton({ locale }: { readonly locale: string }) {
  const zh = productLocale(locale) === 'zh-CN'
  return (
    <div
      className="cxr-guest-share-loading"
      role="status"
      aria-label={zh ? '正在加载分享对话' : 'Loading shared conversation'}
      aria-busy="true"
      data-manager-starting="true"
      data-manager-starting-guest="true"
    >
      <div className="cxr-guest-share-loading-header" aria-hidden="true">
        <span className="cxr-guest-share-loading-pill" />
        <span className="cxr-guest-share-loading-badge" />
      </div>
      <div className="cxr-guest-share-loading-body" aria-hidden="true">
        <span className="cxr-guest-share-loading-line cxr-guest-share-loading-line-short" />
        <span className="cxr-guest-share-loading-line cxr-guest-share-loading-line-wide" />
        <span className="cxr-guest-share-loading-line cxr-guest-share-loading-line-medium" />
      </div>
    </div>
  )
}
