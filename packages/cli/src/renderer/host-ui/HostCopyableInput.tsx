import { useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import { Input } from 'tdesign-react/es/input/index.js'
import { writeTextToClipboard } from '../manager/clipboard.js'
import { HostIcon } from './HostIcon.js'

/** Read-only / copyable Host form input with an inline copy button matching TDesign input chrome. */
export function HostCopyableInput({
  controlId,
  value,
  placeholder,
  disabled,
  readOnly = true,
  locale,
  onChange,
}: {
  readonly controlId?: string
  readonly value: string
  readonly placeholder?: string
  readonly disabled?: boolean
  readonly readOnly?: boolean
  readonly locale: string
  readonly onChange: (value: string) => void
}) {
  const [copied, setCopied] = useState(false)
  const zh = locale.toLowerCase().startsWith('zh')
  const copyLabel = copied ? (zh ? '已复制' : 'Copied') : (zh ? '复制' : 'Copy')
  const handleCopy = () => {
    if (!value) return
    void writeTextToClipboard(value).then(ok => {
      if (!ok) return
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
    })
  }
  return (
    <div className="cxf-copyable-input" data-copied={copied ? 'true' : undefined}>
      <Input
        {...(controlId === undefined ? {} : { id: controlId })}
        className="cxf-copyable-input-field"
        value={value}
        readonly={readOnly}
        disabled={disabled === true}
        {...(placeholder === undefined ? {} : { placeholder })}
        onChange={next => {
          if (!readOnly) onChange(next)
        }}
      />
      <Button
        tag="button"
        type="button"
        variant="outline"
        className="cxf-copyable-input-btn"
        aria-label={copyLabel}
        title={copyLabel}
        data-copied={copied ? 'true' : undefined}
        disabled={!value}
        icon={<HostIcon token={copied ? 'control.check' : 'copy'} size={14} />}
        onClick={handleCopy}
      >
        {copyLabel}
      </Button>
    </div>
  )
}
