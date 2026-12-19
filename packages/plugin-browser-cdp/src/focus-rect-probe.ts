import type { CdpClient } from './cdp-client.js'
import type { BrowserFocusedInputRect } from './types.js'

export const EMPTY_FOCUSED_INPUT_RECT: BrowserFocusedInputRect = Object.freeze({
  editable: false,
  x: 0,
  y: 0,
  width: 0,
  height: 0,
})

/**
 * Build a lightweight, side-effect-free `Runtime.evaluate` snippet that inspects
 * `document.activeElement` (safely descending into open Shadow DOM and same-origin iframes
 * with viewport offset accumulation) and returns the focused editable input or caret rect.
 */
export function buildProbeFocusedInputRectExpression(): string {
  return `(() => {
    try {
      const NON_TEXT = new Set([
        'button',
        'submit',
        'reset',
        'checkbox',
        'radio',
        'range',
        'file',
        'color',
        'hidden',
        'image',
      ]);
      let doc = document;
      let el = doc.activeElement;
      let offsetX = 0;
      let offsetY = 0;
      let depth = 0;
      while (el && depth < 12) {
        depth += 1;
        if (el.shadowRoot && el.shadowRoot.activeElement && el.shadowRoot.activeElement !== el) {
          el = el.shadowRoot.activeElement;
          continue;
        }
        const tagUpper = String(el.tagName || '').toUpperCase();
        if (tagUpper === 'IFRAME' || tagUpper === 'FRAME') {
          let childDoc = null;
          try {
            childDoc = el.contentDocument;
          } catch {
            break;
          }
          if (!childDoc || !childDoc.activeElement) break;
          const frameRect = el.getBoundingClientRect();
          const parentWin = doc.defaultView || window;
          const frameStyle = parentWin && typeof parentWin.getComputedStyle === 'function'
            ? parentWin.getComputedStyle(el)
            : null;
          const borderLeft = frameStyle ? (parseFloat(frameStyle.borderLeftWidth) || 0) : 0;
          const borderTop = frameStyle ? (parseFloat(frameStyle.borderTopWidth) || 0) : 0;
          const paddingLeft = frameStyle ? (parseFloat(frameStyle.paddingLeft) || 0) : 0;
          const paddingTop = frameStyle ? (parseFloat(frameStyle.paddingTop) || 0) : 0;
          offsetX += frameRect.left + borderLeft + paddingLeft;
          offsetY += frameRect.top + borderTop + paddingTop;
          doc = childDoc;
          el = childDoc.activeElement;
          continue;
        }
        break;
      }
      if (!el) return { editable: false, x: 0, y: 0, width: 0, height: 0 };
      const tag = String(el.tagName || '').toLowerCase();
      const inputType = tag === 'input' ? String(el.type || 'text').toLowerCase() : '';
      const isInput = tag === 'input' && !NON_TEXT.has(inputType);
      const isTextarea = tag === 'textarea';
      const ceAttr = typeof el.getAttribute === 'function' ? el.getAttribute('contenteditable') : null;
      const ceLower = ceAttr === null ? null : String(ceAttr).trim().toLowerCase();
      const isContentEditable = Boolean(el.isContentEditable)
        || ceLower === ''
        || ceLower === 'true'
        || ceLower === 'plaintext-only'
        || doc.designMode === 'on';
      const role = typeof el.getAttribute === 'function' ? String(el.getAttribute('role') || '').trim().toLowerCase() : '';
      const isAriaText = role === 'textbox' || role === 'combobox' || role === 'searchbox';
      const disabled = Boolean(el.disabled) || (typeof el.getAttribute === 'function' && el.getAttribute('aria-disabled') === 'true');
      const readOnly = Boolean(el.readOnly);
      if (disabled || readOnly || (!isInput && !isTextarea && !isContentEditable && !isAriaText)) {
        return { editable: false, x: 0, y: 0, width: 0, height: 0 };
      }
      const win = doc.defaultView || window;
      const cs = win && typeof win.getComputedStyle === 'function' ? win.getComputedStyle(el) : null;
      const parsedFontSize = cs ? parseFloat(cs.fontSize) : NaN;
      const fontSize = Number.isFinite(parsedFontSize) && parsedFontSize > 0 ? Math.round(parsedFontSize) : undefined;
      const rawLineHeight = cs ? cs.lineHeight : '';
      const parsedLineHeight = rawLineHeight && rawLineHeight !== 'normal'
        ? parseFloat(rawLineHeight)
        : (fontSize !== undefined ? fontSize * 1.35 : NaN);
      const lineHeight = Number.isFinite(parsedLineHeight) && parsedLineHeight > 0 ? Math.round(parsedLineHeight) : undefined;

      const elRect = el.getBoundingClientRect();
      let left = offsetX + elRect.left;
      let top = offsetY + elRect.top;
      let width = elRect.width;
      let height = elRect.height;

      if (isContentEditable && win && typeof win.getSelection === 'function') {
        const sel = win.getSelection();
        if (sel && sel.rangeCount > 0 && sel.isCollapsed) {
          const range = sel.getRangeAt(0);
          let caretRect = range.getBoundingClientRect();
          if ((!caretRect || caretRect.height <= 0) && typeof range.getClientRects === 'function') {
            const rects = range.getClientRects();
            if (rects && rects.length > 0) caretRect = rects[0];
          }
          if (caretRect && caretRect.height > 0) {
            left = offsetX + caretRect.left;
            top = offsetY + caretRect.top;
            width = Math.max(2, caretRect.width || 0);
            height = caretRect.height;
          }
        }
      }

      const out = {
        editable: true,
        x: Math.round(left),
        y: Math.round(top),
        width: Math.max(0, Math.round(width)),
        height: Math.max(0, Math.round(height)),
      };
      if (fontSize !== undefined) out.fontSize = fontSize;
      if (lineHeight !== undefined) out.lineHeight = lineHeight;
      return out;
    } catch {
      return { editable: false, x: 0, y: 0, width: 0, height: 0 };
    }
  })()`
}

function asFiniteNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/**
 * Sanitize an untrusted `Runtime.evaluate` focus-rect value into a safe `BrowserFocusedInputRect`.
 */
export function parseFocusedInputRect(raw: unknown): BrowserFocusedInputRect {
  if (!raw || typeof raw !== 'object') return EMPTY_FOCUSED_INPUT_RECT
  const record = raw as Record<string, unknown>
  if (record.editable !== true) return EMPTY_FOCUSED_INPUT_RECT
  const x = Math.round(asFiniteNumber(record.x, 0))
  const y = Math.round(asFiniteNumber(record.y, 0))
  const width = Math.max(0, Math.round(asFiniteNumber(record.width, 0)))
  const height = Math.max(0, Math.round(asFiniteNumber(record.height, 0)))
  const fontSize = typeof record.fontSize === 'number' && Number.isFinite(record.fontSize) && record.fontSize > 0
    ? Math.round(record.fontSize)
    : undefined
  const lineHeight =
    typeof record.lineHeight === 'number' && Number.isFinite(record.lineHeight) && record.lineHeight > 0
      ? Math.round(record.lineHeight)
      : undefined
  return {
    editable: true,
    x,
    y,
    width,
    height,
    ...(fontSize !== undefined ? { fontSize } : {}),
    ...(lineHeight !== undefined ? { lineHeight } : {}),
  }
}

/**
 * Best-effort probe of the remote page's currently focused editable input / caret rect
 * in CSS viewport coordinates. Never throws on closed targets or restricted pages.
 */
export async function probeFocusedInputRect(
  client: CdpClient,
  targetId: string,
): Promise<BrowserFocusedInputRect> {
  if (!client.isConnected) return EMPTY_FOCUSED_INPUT_RECT
  try {
    const cdpSessionId = await client.attachToTarget(targetId)
    const res = await client.send<{ result?: { value?: unknown } }>(
      'Runtime.evaluate',
      {
        expression: buildProbeFocusedInputRectExpression(),
        returnByValue: true,
        awaitPromise: false,
      },
      cdpSessionId,
    )
    return parseFocusedInputRect(res.result?.value)
  } catch {
    return EMPTY_FOCUSED_INPUT_RECT
  }
}
