/**
 * Strict allowlist of safe CSS cursor keywords forwarded from a remote CDP page
 * onto the local screencast `<canvas>`. Never allows arbitrary `url(...)` or CSS injection.
 */
export const ALLOWED_BROWSER_CURSORS = [
  'default',
  'pointer',
  'text',
  'move',
  'grab',
  'grabbing',
  'not-allowed',
  'wait',
  'progress',
  'crosshair',
  'help',
  'zoom-in',
  'zoom-out',
  'ew-resize',
  'ns-resize',
  'nesw-resize',
  'nwse-resize',
  'col-resize',
  'row-resize',
  'all-scroll',
  'copy',
  'alias',
  'none',
] as const

export type SafeBrowserCursor = (typeof ALLOWED_BROWSER_CURSORS)[number]

const ALLOWED_CURSOR_SET: ReadonlySet<string> = new Set<string>(ALLOWED_BROWSER_CURSORS)

/**
 * Sanitize an arbitrary cursor string (including comma-separated `url(...), pointer` fallbacks)
 * against the strict safe CSS cursor allowlist, defaulting safely to `'default'`.
 */
export function sanitizeRemoteCursor(raw: unknown): SafeBrowserCursor {
  if (typeof raw !== 'string') return 'default'
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed) return 'default'
  if (ALLOWED_CURSOR_SET.has(trimmed)) {
    return trimmed as SafeBrowserCursor
  }
  // Handle fallback lists such as `url("custom.cur"), pointer` by checking trailing keyword token.
  const parts = trimmed.split(',')
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const token = parts[i]?.trim()
    if (token && ALLOWED_CURSOR_SET.has(token)) {
      return token as SafeBrowserCursor
    }
  }
  return 'default'
}

/**
 * Build a tiny, fast, side-effect-free `Runtime.evaluate` snippet that resolves the effective
 * CSS cursor at viewport CSS coordinates `(x, y)` inside the remote page:
 * - Resolves `elementFromPoint(x, y)` (drilling through open Shadow DOM)
 * - Uses `getComputedStyle(el).cursor` when explicitly set (non-`auto`)
 * - When `'auto'`, infers semantic cursor: clickable controls -> `'pointer'`, editable/text inputs
 *   or direct text node hit via `caretPositionFromPoint` / `caretRangeFromPoint` -> `'text'`,
 *   otherwise `'default'`.
 */
export function buildResolveCursorExpression(x: number, y: number): string {
  const safeX = Number.isFinite(x) ? Math.round(x) : 0
  const safeY = Number.isFinite(y) ? Math.round(y) : 0
  return `(() => {
    try {
      const x = ${safeX}, y = ${safeY};
      let el = document.elementFromPoint(x, y);
      while (el && el.shadowRoot && typeof el.shadowRoot.elementFromPoint === 'function') {
        const inner = el.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === el) break;
        el = inner;
      }
      if (!el) return 'default';
      const raw = String(getComputedStyle(el).cursor || 'auto').trim().toLowerCase();
      if (raw && raw !== 'auto') return raw;
      if (el.closest('a[href], button, [role="button"], select, summary, label[for]')) {
        return 'pointer';
      }
      if (el.closest('input:not([type="button"]):not([type="submit"]):not([type="checkbox"]):not([type="radio"]):not([type="range"]), textarea, [contenteditable="true"]')) {
        return 'text';
      }
      let textNode = null;
      let offset = 0;
      if (typeof document.caretPositionFromPoint === 'function') {
        const pos = document.caretPositionFromPoint(x, y);
        if (pos && pos.offsetNode && pos.offsetNode.nodeType === 3) {
          textNode = pos.offsetNode;
          offset = pos.offset || 0;
        }
      } else if (typeof document.caretRangeFromPoint === 'function') {
        const range = document.caretRangeFromPoint(x, y);
        if (range && range.startContainer && range.startContainer.nodeType === 3) {
          textNode = range.startContainer;
          offset = range.startOffset || 0;
        }
      }
      if (textNode && String(textNode.textContent || '').trim().length > 0) {
        const len = textNode.textContent.length;
        const start = Math.max(0, Math.min(offset, len - 1));
        const end = Math.min(len, start + 1);
        const r = document.createRange();
        r.setStart(textNode, start);
        r.setEnd(textNode, end);
        const rect = r.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0 && x >= rect.left - 3 && x <= rect.right + 3 && y >= rect.top - 3 && y <= rect.bottom + 3) {
          return 'text';
        }
      }
      return 'default';
    } catch {
      return 'default';
    }
  })()`
}
