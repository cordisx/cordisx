import type { KeyboardEventHandler, ReactNode, Ref } from 'react'
import { SearchToolbar } from '../../host-ui/SearchToolbar.js'
import { modelProviderCopy } from '../../model-provider-copy.js'
import { managerCopy, productLocale } from '../../ui-copy.js'

export type ManagerBrowseSearchKind =
  | 'plugins'
  | 'model-services'
  | 'marketplace'
  | 'extension-points'
  | 'routes'
  | 'shortcuts'

/** The same Host search toolbar is used before and after a Manager connects. */
export function ManagerBrowseSearch({
  kind,
  locale,
  value,
  onChange,
  disabled,
  actions,
  trailing,
  placeholder,
  inputRef,
  onKeyDown,
  className,
}: {
  readonly kind: ManagerBrowseSearchKind
  readonly locale: string
  readonly value: string
  readonly onChange: (value: string) => void
  readonly disabled?: boolean
  readonly actions?: ReactNode
  readonly trailing?: ReactNode
  readonly placeholder?: string
  readonly inputRef?: Ref<HTMLInputElement>
  readonly onKeyDown?: KeyboardEventHandler<HTMLInputElement>
  readonly className?: string
}) {
  const field = kind === 'plugins'
    ? {
      label: managerCopy(locale, 'plugins.collection-search-label'),
      placeholder: managerCopy(locale, 'plugins.collection-search-placeholder'),
    }
    : kind === 'extension-points'
    ? {
      label: managerCopy(locale, 'extension.search-label'),
      placeholder: managerCopy(locale, 'extension.search-placeholder'),
    }
    : kind === 'routes'
    ? {
      label: managerCopy(locale, 'routes.search-label'),
      placeholder: managerCopy(locale, 'routes.search-placeholder'),
    }
    : kind === 'model-services'
    ? {
      label: modelProviderCopy(locale).search,
      placeholder: modelProviderCopy(locale).search,
      toolbar: managerCopy(locale, 'catalog.tools'),
    }
    : kind === 'shortcuts'
    ? productLocale(locale) === 'zh-CN'
      ? {
        label: '搜索快捷键',
        placeholder: '搜索快捷键、场景、插件或按键…',
        toolbar: '搜索快捷键',
      }
      : {
        label: 'Search shortcuts',
        placeholder: 'Search shortcuts, scenes, plugins, or keys…',
        toolbar: 'Search shortcuts',
      }
    : productLocale(locale) === 'zh-CN'
    ? { label: '搜索插件…', placeholder: '搜索插件…', toolbar: '搜索和筛选商店插件' }
    : { label: 'Search plugins…', placeholder: 'Search plugins…', toolbar: 'Search and filter Marketplace plugins' }
  return (
    <SearchToolbar
      {...(className === undefined ? {} : { className })}
      toolbarLabel={'toolbar' in field ? field.toolbar : field.label}
      aria-label={field.label}
      placeholder={placeholder ?? field.placeholder}
      clearLabel={locale.startsWith('zh') ? '清除搜索' : 'Clear search'}
      value={value}
      onChange={onChange}
      disabled={disabled}
      actions={actions}
      trailing={trailing}
      {...(inputRef === undefined ? {} : { inputRef })}
      {...(onKeyDown === undefined ? {} : { onKeyDown })}
    />
  )
}
