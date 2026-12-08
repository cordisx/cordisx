/** @jsxImportSource react */
import { type KeyboardEvent, type ReactNode, type RefObject, useEffect, useMemo, useRef, useState } from 'react'
import type { SearchableMenuItem, SearchableMenuProps } from '../../ui.js'
import { HostIcon } from './HostIcon.js'
import { Popover } from './Popover.js'

/** Split a search query into normalized whitespace-delimited terms. */
export function searchableTerms(value: string, locale?: string): readonly string[] {
  const normalized = locale ? value.trim().toLocaleLowerCase(locale) : value.trim().toLowerCase()
  return normalized.split(/\s+/u).filter(Boolean)
}

/** Order-independent multi-term substring match across candidate strings. */
export function matchesSearchableTerms(
  values: readonly string[],
  terms: readonly string[],
  locale?: string,
): boolean {
  if (terms.length === 0) return true
  const normalized = values.map(value => (locale ? value.toLocaleLowerCase(locale) : value.toLowerCase()))
  return terms.every(term => normalized.some(value => value.includes(term)))
}

/** Filter items by label, id, and searchText while preserving exact source order. */
export function filterSearchableMenuItems<Item extends Pick<SearchableMenuItem, 'id' | 'label' | 'searchText'>>(
  items: readonly Item[],
  query: string,
  locale?: string,
): readonly Item[] {
  const terms = searchableTerms(query, locale)
  if (terms.length === 0) return items
  return items.filter(item => matchesSearchableTerms([item.label, item.id, ...(item.searchText ?? [])], terms, locale))
}

export interface MenuChoiceRowProps {
  readonly className: string
  readonly selected: boolean
  readonly disabled?: boolean
  readonly onSelect: () => void
  readonly leading?: ReactNode
  readonly showLeadingSlot?: boolean
  readonly leadingClassName?: string
  readonly content: ReactNode
  readonly checkClassName?: string
  readonly title?: string
  readonly 'aria-label'?: string
  readonly 'data-option-id'?: string
  readonly 'data-provider-id'?: string
  readonly 'data-has-leading'?: 'true' | 'false'
  readonly 'data-menu-initial'?: true
}

/** Shared Host-internal radio choice row reused by both desktop ModelProviderSelector and public SearchableMenu. */
export function MenuChoiceRow({
  className,
  selected,
  disabled = false,
  onSelect,
  leading,
  showLeadingSlot = true,
  leadingClassName,
  content,
  checkClassName,
  title,
  'aria-label': ariaLabel,
  'data-option-id': dataOptionId,
  'data-provider-id': dataProviderId,
  'data-has-leading': dataHasLeading,
  'data-menu-initial': dataMenuInitial,
}: MenuChoiceRowProps) {
  return (
    <button
      type="button"
      className={className}
      role="menuitemradio"
      aria-checked={selected}
      disabled={disabled}
      onClick={onSelect}
      {...(ariaLabel === undefined ? {} : { 'aria-label': ariaLabel })}
      {...(title === undefined ? {} : { title })}
      {...(dataOptionId === undefined ? {} : { 'data-option-id': dataOptionId })}
      {...(dataProviderId === undefined ? {} : { 'data-provider-id': dataProviderId })}
      {...(dataHasLeading === undefined ? {} : { 'data-has-leading': dataHasLeading })}
      {...(dataMenuInitial === undefined ? {} : { 'data-menu-initial': dataMenuInitial })}
    >
      {showLeadingSlot
        ? (leadingClassName !== undefined
          ? <span className={leadingClassName} aria-hidden="true">{leading ?? null}</span>
          : leading)
        : null}
      {content}
      {checkClassName !== undefined
        ? (
          <span className={checkClassName} aria-hidden="true">
            {selected ? <HostIcon token="control.check" /> : null}
          </span>
        )
        : (selected ? <HostIcon token="control.check" /> : <span />)}
    </button>
  )
}

export interface MenuSearchRowProps {
  readonly inputRef?: RefObject<HTMLInputElement | null>
  readonly value: string
  readonly onChange: (value: string) => void
  readonly placeholder: string
  readonly ariaLabel: string
  readonly clearLabel: string
  readonly disabled?: boolean
  readonly className?: string
  readonly clearButtonClassName?: string
  readonly containerSelector?: string
  readonly choiceSelector?: string
  readonly onArrowNavigate?: (direction: 'first' | 'last') => void
  readonly onEnterCommit?: () => void
}

/** Shared bottom search bar used by both desktop ModelProviderSelector and public SearchableMenu. */
export function MenuSearchRow({
  inputRef,
  value,
  onChange,
  placeholder,
  ariaLabel,
  clearLabel,
  disabled = false,
  className = 'cxr-ui-searchable-menu__search',
  clearButtonClassName = 'cxr-ui-searchable-menu__clear',
  containerSelector,
  choiceSelector = '[role="menuitemradio"]:not(:disabled)',
  onArrowNavigate,
  onEnterCommit,
}: MenuSearchRowProps) {
  const localRef = useRef<HTMLInputElement>(null)
  const resolvedRef = inputRef ?? localRef

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (onArrowNavigate) {
        onArrowNavigate(event.key === 'ArrowUp' ? 'last' : 'first')
        return
      }
      const container = containerSelector
        ? event.currentTarget.closest(containerSelector)
        : event.currentTarget.closest('[role="menu"], [role="dialog"]')
      const choices = container?.querySelectorAll<HTMLButtonElement>(choiceSelector)
      const choice = event.key === 'ArrowUp' ? choices?.[choices.length - 1] : choices?.[0]
      choice?.focus()
      choice?.scrollIntoView?.({ block: 'nearest' })
      return
    }
    if (event.key === 'Enter' && onEnterCommit) {
      event.preventDefault()
      onEnterCommit()
    }
  }

  return (
    <div className={className}>
      <HostIcon token="action.search" />
      <input
        ref={resolvedRef}
        type="search"
        aria-label={ariaLabel}
        placeholder={placeholder}
        value={value}
        disabled={disabled}
        onChange={event => onChange(event.currentTarget.value)}
        onInput={event => onChange(event.currentTarget.value)}
        onKeyDown={handleKeyDown}
      />
      <button
        type="button"
        className={clearButtonClassName}
        aria-label={clearLabel}
        title={clearLabel}
        disabled={disabled || value.length === 0}
        onClick={() => {
          onChange('')
          resolvedRef.current?.focus()
        }}
      >
        <HostIcon token="action.close" />
      </button>
    </div>
  )
}

/** Public Host-owned Codex-style searchable selector menu with scrollable list and pinned bottom search bar. */
export function PublicSearchableMenu({
  open,
  onOpenChange,
  trigger,
  items,
  onSelect,
  'aria-label': ariaLabel,
  placement = 'top',
  align = 'start',
  className,
  header,
  footer,
  searchable = 'always',
  searchThreshold = 5,
  searchPlaceholder = 'Search',
  searchLabel,
  clearSearchLabel = 'Clear search',
  emptyLabel = 'No options available',
  noMatchesLabel = 'No matching options',
  locale,
}: SearchableMenuProps) {
  const [query, setQuery] = useState('')
  const menuBodyRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const openerRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (open) {
      openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    } else {
      setQuery('')
    }
  }, [open])

  const showSearch = searchable === 'always' || (searchable === 'auto' && items.length > searchThreshold)

  useEffect(() => {
    if (!showSearch) setQuery('')
  }, [showSearch])

  const filteredItems = useMemo(
    () => (showSearch ? filterSearchableMenuItems(items, query, locale) : items),
    [items, locale, query, showSearch],
  )
  const hasAnyLeading = useMemo(() => items.some(item => item.leading !== undefined), [items])

  const enabledChoices = (): HTMLButtonElement[] =>
    menuBodyRef.current === null
      ? []
      : [...menuBodyRef.current.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled)')]

  const focusChoice = (direction: 'first' | 'last') => {
    const choices = enabledChoices()
    const target = direction === 'last' ? choices.at(-1) : choices[0]
    target?.focus()
    target?.scrollIntoView?.({ block: 'nearest' })
  }

  useEffect(() => {
    if (!open) return
    let active = true
    queueMicrotask(() => {
      if (!active) return
      const root = menuBodyRef.current
      if (root === null || root.contains(document.activeElement)) return
      const initial =
        root.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"]:not(:disabled)')
          ?? enabledChoices()[0]
      if (initial) initial.focus({ preventScroll: true })
      else if (showSearch) searchInputRef.current?.focus({ preventScroll: true })
    })
    return () => {
      active = false
    }
  }, [open, showSearch])

  const handleMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (
      event.target instanceof Element
      && event.target.closest('input,textarea,select,[role="slider"],[contenteditable="true"]')
    ) {
      return
    }
    const choices = enabledChoices()
    if (choices.length === 0) return
    const index = choices.indexOf(document.activeElement as HTMLButtonElement)
    const next = event.key === 'ArrowDown'
      ? choices[(index + 1 + choices.length) % choices.length]
      : event.key === 'ArrowUp'
      ? choices[(index - 1 + choices.length) % choices.length]
      : event.key === 'Home'
      ? choices[0]
      : event.key === 'End'
      ? choices.at(-1)
      : undefined
    if (next !== undefined) {
      event.preventDefault()
      event.stopPropagation()
      next.focus()
      next.scrollIntoView?.({ block: 'nearest' })
    }
  }

  const selectAndClose = (id: string) => {
    const opener = openerRef.current
    onSelect(id)
    onOpenChange(false)
    queueMicrotask(() => {
      if (opener?.isConnected) opener.focus({ preventScroll: true })
    })
  }

  const commitFirstMatch = () => {
    if (query.trim().length === 0) return
    const first = filteredItems.find(item => item.disabled !== true)
    if (first === undefined) return
    selectAndClose(first.id)
  }

  const resolvedSearchLabel = searchLabel ?? searchPlaceholder
  const content = (
    <div
      ref={menuBodyRef}
      className="cxr-ui-searchable-menu__body"
      onKeyDown={handleMenuKeyDown}
    >
      {header !== undefined ? <div className="cxr-ui-searchable-menu__header">{header}</div> : null}
      <div className="cxr-ui-searchable-menu__scroll" role="menu" aria-label={ariaLabel}>
        {filteredItems.map(item => (
          <MenuChoiceRow
            key={item.id}
            className="cxr-ui-searchable-menu__choice"
            selected={item.selected === true}
            disabled={item.disabled === true}
            aria-label={item['aria-label'] ?? item.label}
            title={item.title ?? item.label}
            data-option-id={item.id}
            data-has-leading={hasAnyLeading ? 'true' : 'false'}
            showLeadingSlot={hasAnyLeading}
            leadingClassName="cxr-ui-searchable-menu__leading"
            leading={item.leading ?? null}
            content={
              <span className="cxr-ui-searchable-menu__text">
                <span className="cxr-ui-searchable-menu__label">{item.label}</span>
                {item.description !== undefined
                  ? <span className="cxr-ui-searchable-menu__desc">{item.description}</span>
                  : null}
              </span>
            }
            checkClassName="cxr-ui-searchable-menu__check"
            onSelect={() => selectAndClose(item.id)}
          />
        ))}
        {filteredItems.length === 0
          ? (
            <div className="cxr-ui-searchable-menu__empty" role="status">
              {query.trim().length > 0 ? noMatchesLabel : emptyLabel}
            </div>
          )
          : null}
        {footer !== undefined ? <div className="cxr-ui-searchable-menu__footer">{footer}</div> : null}
      </div>
      {showSearch
        ? (
          <MenuSearchRow
            inputRef={searchInputRef}
            value={query}
            onChange={setQuery}
            placeholder={searchPlaceholder}
            ariaLabel={resolvedSearchLabel}
            clearLabel={clearSearchLabel}
            onArrowNavigate={focusChoice}
            onEnterCommit={commitFirstMatch}
          />
        )
        : null}
    </div>
  )

  return (
    <Popover
      open={open}
      onOpenChange={onOpenChange}
      trigger={trigger}
      content={content}
      placement={placement}
      align={align}
      role="dialog"
      aria-label={ariaLabel}
      className={['cxr-ui-searchable-menu', className].filter(Boolean).join(' ')}
    />
  )
}
