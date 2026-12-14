import { Dropdown, type DropdownOption } from 'tdesign-react/es/dropdown/index.js'
import { HostIcon } from './HostIcon.js'
import { IconButton } from './IconButton.js'
import type { ManagerIconToken } from '../icons.js'

export interface MoreMenuItem {
  readonly id: string
  readonly label: string
  readonly icon: ManagerIconToken
  readonly theme?: 'default' | 'success' | 'warning' | 'error'
  readonly disabled?: boolean
  readonly onSelect: () => void
}

export function MoreMenu({ label, items, onOpenChange }: {
  readonly label: string
  readonly items: readonly MoreMenuItem[]
  readonly onOpenChange?: (open: boolean) => void
}) {
  const options: DropdownOption[] = items.map(item => ({
    value: item.id,
    content: item.label,
    prefixIcon: <HostIcon token={item.icon} />,
    ...(item.theme === undefined ? {} : { theme: item.theme }),
    ...(item.disabled === undefined ? {} : { disabled: item.disabled }),
  }))
  return (
    <Dropdown
      trigger="click"
      placement="bottom-right"
      options={options}
      minColumnWidth={180}
      {...(onOpenChange ? { popupProps: { onVisibleChange: onOpenChange } } : {})}
      onClick={item => items.find(candidate => candidate.id === item.value)?.onSelect()}
    >
      <span>
        <IconButton icon="more" label={label} aria-haspopup="menu" />
      </span>
    </Dropdown>
  )
}
