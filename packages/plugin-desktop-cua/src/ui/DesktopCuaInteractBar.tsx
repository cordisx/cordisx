import { Button, Input } from 'cordisx/ui'
import { SendIcon } from './desktop-cua-icons.js'

export interface DesktopCuaInteractBarProps {
  readonly zh: boolean
  readonly quickText: string
  readonly onQuickTextChange: (value: string) => void
  readonly onSendQuickText: () => void
  readonly onPressKey: (key: string) => void
}

/**
 * Compact background-delivery text & quick-key bar rendered below `DesktopCuaPane`
 * when operate mode is active, built with `cordisx/ui` primitives.
 */
export function DesktopCuaInteractBar({
  zh,
  quickText,
  onQuickTextChange,
  onSendQuickText,
  onPressKey,
}: DesktopCuaInteractBarProps) {
  return (
    <div className="cxc-interact-bar" data-light-interact-bar="true">
      <Input
        size="small"
        type="text"
        className="cxc-text-input"
        value={quickText}
        placeholder={zh
          ? '后台输入文本（通过 type_text 发送，不抢占前台焦点）…'
          : 'Type text in background (no focus steal)…'}
        aria-label={zh ? '后台输入文本' : 'Background text input'}
        onChange={onQuickTextChange}
        onKeyDown={event => {
          if (event.key === 'Enter') {
            event.preventDefault()
            onSendQuickText()
          }
        }}
      />
      <Button
        size="small"
        variant="secondary"
        disabled={!quickText}
        data-action="send-quick-text"
        onClick={onSendQuickText}
      >
        <SendIcon size={16} />
        <span>{zh ? '输入' : 'Type'}</span>
      </Button>
      <Button
        size="small"
        variant="secondary"
        data-action="press-key-enter"
        onClick={() => onPressKey('Return')}
      >
        Enter
      </Button>
      <Button
        size="small"
        variant="secondary"
        data-action="press-key-escape"
        onClick={() => onPressKey('Escape')}
      >
        Esc
      </Button>
    </div>
  )
}
