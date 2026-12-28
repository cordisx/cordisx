import { accessSync, constants } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type { ChildProcess } from 'node:child_process'
import { build } from 'esbuild'
import { expect, it } from 'vitest'
import { CdpClient, stopChrome } from './fixtures/native-browser-cdp.js'
import { launchChrome, waitForChromeTarget } from './fixtures/native-browser-launch.js'

const chrome = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ...(process.env.PATH ?? '').split(path.delimiter).flatMap(directory =>
    ['google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser'].map(name => path.join(directory, name))
  ),
].find(candidate => {
  if (!candidate || !path.isAbsolute(candidate)) return false
  try {
    accessSync(candidate, constants.X_OK)
    return true
  } catch {
    return false
  }
})

// Exact Web Manager CSP from packages/cli/src/cli/manager-web.ts.
const MANAGER_WEB_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; style-src-elem 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; worker-src 'self'; connect-src 'self';"

const FIXTURE_STYLES = `
:root[data-theme="dark"] {
  --cx-surface: #17191d;
  --cx-surface-raised: #20242b;
  --cx-text: #eef0f3;
  --cx-muted: #aeb5c3;
  --cx-border: rgb(255 255 255 / 12%);
  --cx-primary: #3b82f6;
  --cx-focus: #c7ccd4;
}
:root[data-theme="light"] {
  --cx-surface: #f8fafc;
  --cx-surface-raised: #ffffff;
  --cx-text: #18212f;
  --cx-muted: #526071;
  --cx-border: rgb(24 33 47 / 18%);
  --cx-primary: #245fba;
  --cx-focus: #245fba;
}
html, body {
  margin: 0;
  padding: 0;
  background: var(--cx-surface);
  color: var(--cx-text);
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", "Segoe UI", sans-serif;
  font-size: 14px;
  line-height: 1.5;
}
.stage {
  padding: 24px;
  width: 460px;
  box-sizing: border-box;
}
.composer-card {
  border: 1px solid var(--cx-border);
  border-radius: 14px;
  background: var(--cx-surface-raised);
  padding: 10px 12px;
}
`

interface CaretSample {
  readonly cursorLeft: number
  readonly cursorTop: number
  readonly cursorRight: number
  readonly cursorBottom: number
  readonly expectedLeft: number
  readonly expectedTop: number
  readonly dx: number
  readonly dy: number
  readonly visibleInContainer: boolean
  readonly renderMode: string
  readonly nativeText: string
  readonly renderKind: string
  readonly violations: number
}

it.skipIf(chrome === undefined)(
  'keeps Shikitor composer caret visible and pixel-accurate across soft-wrapping, Shift+Enter newlines, vertical scroll, resize, and folded quote pills under strict CSP',
  async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'cordisx-caret-geometry-'))
    const server = createServer()
    let browser: ChildProcess | undefined
    let cdp: CdpClient | undefined
    try {
      const editorPath = path.resolve('packages/cli/src/renderer/host-ui/PublicMarkdownEditor.tsx')
      const bundle = await build({
        stdin: {
          contents: `
            import React, { useRef, useState } from 'react';
            import { createRoot } from 'react-dom/client';
            import { PublicMarkdownEditor } from ${JSON.stringify(editorPath)};

            globalThis.__violations = [];
            document.addEventListener('securitypolicyviolation', event => {
              globalThis.__violations.push({
                directive: event.effectiveDirective || event.violatedDirective,
                blockedURI: event.blockedURI,
              });
            });

            const QUOTE_PATTERN = /\\[\\[(?:quote:([a-z0-9-]+)|q:([0-9]+))\\]\\]/gi;
            const QUOTE_LABELS = {
              '230e780e-88e1-4f48-a417-10d734a9ac20': '短引用',
              '9f8c7b6a-5432-4109-8765-43210fedcba9': '交给原开发对话更新技能和经验文',
              '557c3025-6669-418a-93d6-2b1e7e2999a8': '单。仓库里也找到了对应的云控...',
              '1': '这是一段比原始短标记宽很多的引用预览标题',
              '2': '第二段同样宽于原始短标记的引用预览标题',
            };

            function extractReplacements(text) {
              const items = [];
              QUOTE_PATTERN.lastIndex = 0;
              let match;
              while ((match = QUOTE_PATTERN.exec(text)) !== null) {
                const id = match[1] || match[2];
                items.push({
                  id,
                  start: match.index,
                  end: match.index + match[0].length,
                  prefix: '❝',
                  label: QUOTE_LABELS[id] || '引用片段',
                  tone: 'quote',
                  removable: true,
                  interaction: 'atomic',
                });
              }
              return items;
            }

            function Harness() {
              const [value, setValue] = useState('');
              const [maxHeight, setMaxHeight] = useState(140);
              const editorRef = useRef(null);
              globalThis.__editorHandle = editorRef;
              globalThis.__setValue = next => setValue(next);
              globalThis.__setMaxHeight = next => setMaxHeight(next);
              globalThis.__setTheme = theme => {
                document.documentElement.dataset.theme = theme;
                document.documentElement.dataset.cordisxAppTheme = theme;
              };
              globalThis.__setStageWidth = width => {
                const stage = document.querySelector('.stage');
                if (stage) stage.style.width = width + 'px';
              };

              return React.createElement(
                'div',
                { className: 'stage' },
                React.createElement(
                  'div',
                  { className: 'composer-card' },
                  React.createElement(PublicMarkdownEditor, {
                    ref: editorRef,
                    value,
                    onValueChange: setValue,
                    embedded: true,
                    maxHeight,
                    placeholder: '输入消息…',
                    'aria-label': 'Composer',
                    inlineReplacements: extractReplacements(value),
                  }),
                ),
              );
            }

            createRoot(document.getElementById('root')).render(React.createElement(Harness));
            globalThis.__mounted = true;

            // Independent ground-truth text/caret coordinate oracle using a fresh DOM Range mirror.
            globalThis.__probeCaret = (expectedOffset) => {
              const ta = document.querySelector('textarea[aria-label="Composer"]');
              const shikitor = document.querySelector('.shikitor.shikitor--attached');
              const container = shikitor.querySelector('.shikitor-container');
              const output = shikitor.querySelector('.shikitor-output');
              const cursor = shikitor.querySelector('.shikitor-cursor');
              const containerRect = container.getBoundingClientRect();
              const cursorRect = cursor.getBoundingClientRect();
              const taStyle = getComputedStyle(ta);
              const lh = parseFloat(taStyle.lineHeight) || 21;
              const offset = typeof expectedOffset === 'number' ? expectedOffset : ta.selectionStart;

              // Ground-truth oracle:
              // If html output has active pills matching ta.value, read the rendered DOM directly;
              // otherwise use an independent width-matched pre-wrap probe.
              let expectedLeft = containerRect.left;
              let expectedTop = containerRect.top;
              const pills = [...output.querySelectorAll('[data-shikitor-inline-replacement]')];
              const htmlMatches = output.dataset.renderKind === 'html' && pills.length > 0 && pills.every(p => {
                const s = Number(p.dataset.shikitorSourceStart);
                const e = Number(p.dataset.shikitorSourceEnd);
                return p.dataset.shikitorSourceText === ta.value.slice(s, e);
              });

              if (htmlMatches) {
                const lines = ta.value.split('\\n');
                let rem = offset;
                let lineIdx = 0;
                while (lineIdx < lines.length - 1 && rem > lines[lineIdx].length) {
                  rem -= lines[lineIdx].length + 1;
                  lineIdx++;
                }
                const lineEl = output.querySelector('.shikitor-output-line[data-line="' + (lineIdx + 1) + '"]');
                if (lines[lineIdx].length === 0) {
                  const lr = lineEl.getBoundingClientRect();
                  expectedLeft = lr.left;
                  expectedTop = lr.top + (lr.height - lh) / 2;
                } else {
                  const lineStart = ta.value.split('\\n').slice(0, lineIdx).reduce((a, l) => a + l.length + 1, 0);
                  let cur = lineStart;
                  let found = false;
                  let endFallback = null;
                  const walk = (node) => {
                    if (found) return;
                    if (node instanceof HTMLElement && node.hasAttribute('data-shikitor-inline-replacement')) {
                      const s = Number(node.dataset.shikitorSourceStart);
                      const e = Number(node.dataset.shikitorSourceEnd);
                      if (offset === s) {
                        const r = node.getBoundingClientRect();
                        expectedLeft = r.left;
                        expectedTop = r.top + (r.height - lh) / 2;
                        found = true;
                        return;
                      }
                      if (offset === e) {
                        const r = node.getBoundingClientRect();
                        expectedLeft = r.right;
                        expectedTop = r.top + (r.height - lh) / 2;
                        found = true;
                        return;
                      }
                      cur = e;
                      return;
                    }
                    if (node.nodeType === 3) {
                      const len = node.textContent.length;
                      if (offset >= cur && offset < cur + len) {
                        const range = document.createRange();
                        range.setStart(node, offset - cur);
                        range.setEnd(node, offset - cur + 1);
                        const r = range.getClientRects()[0] || range.getBoundingClientRect();
                        expectedLeft = r.left;
                        expectedTop = r.top + (r.height - lh) / 2;
                        found = true;
                        return;
                      }
                      if (offset === cur + len && len > 0) {
                        const range = document.createRange();
                        range.setStart(node, len - 1);
                        range.setEnd(node, len);
                        const r = range.getClientRects()[0] || range.getBoundingClientRect();
                        endFallback = { left: r.right, top: r.top + (r.height - lh) / 2 };
                      }
                      cur += len;
                      return;
                    }
                    for (let c = node.firstChild; c; c = c.nextSibling) walk(c);
                  };
                  walk(lineEl);
                  if (!found && endFallback) {
                    expectedLeft = endFallback.left;
                    expectedTop = endFallback.top;
                  }
                }
              } else {
                const probe = document.createElement('div');
                const padL = parseFloat(taStyle.paddingLeft) || 0;
                const padR = parseFloat(taStyle.paddingRight) || 0;
                const w = ta.clientWidth - padL - padR;
                probe.style.position = 'fixed';
                probe.style.top = '0';
                probe.style.left = '-50000px';
                probe.style.visibility = 'hidden';
                probe.style.boxSizing = 'content-box';
                probe.style.width = w + 'px';
                probe.style.fontFamily = taStyle.fontFamily;
                probe.style.fontSize = taStyle.fontSize;
                probe.style.fontWeight = taStyle.fontWeight;
                probe.style.lineHeight = taStyle.lineHeight;
                probe.style.letterSpacing = taStyle.letterSpacing;
                probe.style.wordSpacing = taStyle.wordSpacing;
                probe.style.tabSize = taStyle.tabSize;
                probe.style.whiteSpace = taStyle.whiteSpace;
                probe.style.wordBreak = taStyle.wordBreak;
                probe.style.overflowWrap = taStyle.overflowWrap;
                const text = ta.value;
                const textNode = document.createTextNode(text);
                const endSpan = document.createElement('span');
                endSpan.textContent = '\\u200b';
                if (offset < text.length && text[offset] === '\\n' && (offset === 0 || text[offset - 1] === '\\n')) {
                  probe.append(document.createTextNode(text.slice(0, offset)));
                  const midSpan = document.createElement('span');
                  midSpan.textContent = '\\u200b';
                  probe.append(midSpan, document.createTextNode(text.slice(offset)), endSpan);
                  document.body.append(probe);
                  const pr = probe.getBoundingClientRect();
                  const mr = midSpan.getBoundingClientRect();
                  expectedLeft = containerRect.left + (mr.left - pr.left) - ta.scrollLeft;
                  expectedTop = containerRect.top + (mr.top - pr.top) + (mr.height - lh) / 2 - ta.scrollTop;
                } else {
                  probe.append(textNode, endSpan);
                  document.body.append(probe);
                  const pr = probe.getBoundingClientRect();
                  if (offset === text.length && (text.length === 0 || text[text.length - 1] === '\\n')) {
                    const er = endSpan.getBoundingClientRect();
                    expectedLeft = containerRect.left + (er.left - pr.left) - ta.scrollLeft;
                    expectedTop = containerRect.top + (er.top - pr.top) + (er.height - lh) / 2 - ta.scrollTop;
                  } else if (offset < text.length && text[offset] !== '\\n') {
                    const range = document.createRange();
                    range.setStart(textNode, offset);
                    range.setEnd(textNode, offset + 1);
                    const r = range.getClientRects()[0] || range.getBoundingClientRect();
                    expectedLeft = containerRect.left + (r.left - pr.left) - ta.scrollLeft;
                    expectedTop = containerRect.top + (r.top - pr.top) + (r.height - lh) / 2 - ta.scrollTop;
                  } else {
                    const range = document.createRange();
                    range.setStart(textNode, offset - 1);
                    range.setEnd(textNode, offset);
                    const r = range.getClientRects()[0] || range.getBoundingClientRect();
                    expectedLeft = containerRect.left + (r.right - pr.left) - ta.scrollLeft;
                    expectedTop = containerRect.top + (r.top - pr.top) + (r.height - lh) / 2 - ta.scrollTop;
                  }
                }
                probe.remove();
              }

              // Shikitor adds +1px vertical margin on .shikitor-cursor (height = line-height - 2px).
              const adjustedExpectedTop = expectedTop + 1;
              const clampedExpectedLeft = Math.min(expectedLeft, containerRect.right - 2);
              const dx = Math.abs(cursorRect.left - clampedExpectedLeft);
              const dy = Math.abs(cursorRect.top - adjustedExpectedTop);
              const visibleInContainer =
                cursorRect.width >= 1 &&
                cursorRect.height >= 12 &&
                cursorRect.left >= containerRect.left - 1 &&
                cursorRect.right <= containerRect.right + 1 &&
                cursorRect.top >= containerRect.top - 1 &&
                cursorRect.bottom <= containerRect.bottom + 1;

              return {
                cursorLeft: Math.round(cursorRect.left * 10) / 10,
                cursorTop: Math.round(cursorRect.top * 10) / 10,
                cursorRight: Math.round(cursorRect.right * 10) / 10,
                cursorBottom: Math.round(cursorRect.bottom * 10) / 10,
                expectedLeft: Math.round(clampedExpectedLeft * 10) / 10,
                expectedTop: Math.round(adjustedExpectedTop * 10) / 10,
                dx: Math.round(dx * 10) / 10,
                dy: Math.round(dy * 10) / 10,
                visibleInContainer,
                renderMode: shikitor.dataset.shikitorRenderMode || '',
                nativeText: ta.dataset.cordisxEditorNativeText || '',
                renderKind: output.dataset.renderKind || '',
                violations: globalThis.__violations.length,
              };
            };

            globalThis.__probeImeAlignment = (anchorOffset) => {
              const ta = document.querySelector('textarea[aria-label="Composer"]');
              const wrapper = ta.closest('.cxr-markdown-editor');
              const shikitor = document.querySelector('.shikitor.shikitor--attached');
              const container = shikitor.querySelector('.shikitor-container');
              const output = shikitor.querySelector('.shikitor-output');
              const taRect = ta.getBoundingClientRect();
              const taStyle = getComputedStyle(ta);
              const lh = parseFloat(taStyle.lineHeight) || 21;
              const padL = parseFloat(taStyle.paddingLeft) || 0;
              const padR = parseFloat(taStyle.paddingRight) || 0;
              const padT = parseFloat(taStyle.paddingTop) || 0;
              const borderL = parseFloat(taStyle.borderLeftWidth) || 0;
              const borderT = parseFloat(taStyle.borderTopWidth) || 0;
              const offset = typeof anchorOffset === 'number' ? anchorOffset : ta.selectionStart;

              // Visual anchor from live rendered DOM (via __probeCaret oracle minus the +1px cursor margin).
              const visualProbe = globalThis.__probeCaret(offset);
              const visualAnchorClientX = visualProbe.expectedLeft;
              const visualAnchorClientY = visualProbe.expectedTop - 1;

              // Independent native textarea anchor probe (no pills).
              const probe = document.createElement('div');
              const w = ta.clientWidth - padL - padR;
              probe.style.position = 'fixed';
              probe.style.top = '0';
              probe.style.left = '-50000px';
              probe.style.visibility = 'hidden';
              probe.style.boxSizing = 'content-box';
              probe.style.width = w + 'px';
              probe.style.fontFamily = taStyle.fontFamily;
              probe.style.fontSize = taStyle.fontSize;
              probe.style.fontWeight = taStyle.fontWeight;
              probe.style.lineHeight = taStyle.lineHeight;
              probe.style.letterSpacing = taStyle.letterSpacing;
              probe.style.wordSpacing = taStyle.wordSpacing;
              probe.style.tabSize = taStyle.tabSize;
              probe.style.whiteSpace = taStyle.whiteSpace;
              probe.style.wordBreak = taStyle.wordBreak;
              probe.style.overflowWrap = taStyle.overflowWrap;
              const text = ta.value;
              const textNode = document.createTextNode(text);
              const endSpan = document.createElement('span');
              endSpan.textContent = '\\u200b';
              probe.append(textNode, endSpan);
              document.body.append(probe);
              const pr = probe.getBoundingClientRect();
              let nativeLocalX = 0;
              let nativeLocalY = 0;
              if (offset === text.length && (text.length === 0 || text[text.length - 1] === '\\n')) {
                const er = endSpan.getBoundingClientRect();
                nativeLocalX = er.left - pr.left;
                nativeLocalY = er.top - pr.top + (er.height - lh) / 2;
              } else if (offset < text.length && text[offset] !== '\\n') {
                const range = document.createRange();
                range.setStart(textNode, offset);
                range.setEnd(textNode, offset + 1);
                const r = range.getClientRects()[0] || range.getBoundingClientRect();
                nativeLocalX = r.left - pr.left;
                nativeLocalY = r.top - pr.top + (r.height - lh) / 2;
              } else if (offset > 0) {
                const range = document.createRange();
                range.setStart(textNode, offset - 1);
                range.setEnd(textNode, offset);
                const r = range.getClientRects()[0] || range.getBoundingClientRect();
                nativeLocalX = r.right - pr.left;
                nativeLocalY = r.top - pr.top + (r.height - lh) / 2;
              }
              probe.remove();

              const nativeAnchorX = borderL + padL + nativeLocalX - ta.scrollLeft;
              const nativeAnchorY = borderT + padT + nativeLocalY - ta.scrollTop;
              const matrix = new DOMMatrix(taStyle.transform === 'none' ? undefined : taStyle.transform);
              const firstPill = output.querySelector('.cxr-md-inline-pill');
              return {
                taLeft: taRect.left,
                taTop: taRect.top,
                nativeAnchorX,
                nativeAnchorY,
                visualAnchorClientX,
                visualAnchorClientY,
                errX: Math.abs((taRect.left + nativeAnchorX) - visualAnchorClientX),
                errY: Math.abs((taRect.top + nativeAnchorY) - visualAnchorClientY),
                tx: Math.round(matrix.m41 * 10) / 10,
                ty: Math.round(matrix.m42 * 10) / 10,
                transform: ta.style.transform,
                imeAligned: wrapper?.dataset.cxImeAligned || '',
                wrapperOverflow: wrapper ? getComputedStyle(wrapper).overflow : '',
                pillBackground: firstPill ? getComputedStyle(firstPill, '::before').backgroundColor : '',
                shikitorZIndex: Number(getComputedStyle(shikitor).zIndex) || 0,
                taZIndex: Number(taStyle.zIndex) || 0,
                violations: globalThis.__violations.length,
              };
            };
          `,
          resolveDir: process.cwd(),
          sourcefile: 'caret-geometry-fixture.tsx',
          loader: 'tsx',
        },
        bundle: true,
        format: 'esm',
        platform: 'browser',
        plugins: [
          {
            name: 'css-inline-query',
            setup(buildApi) {
              buildApi.onResolve({ filter: /\.css\?inline$/ }, args => ({
                path: path.resolve(args.resolveDir, args.path.replace(/\?inline$/, '')),
                namespace: 'css-inline',
              }))
              buildApi.onLoad({ filter: /.*/, namespace: 'css-inline' }, async args => {
                const { readFile } = await import('node:fs/promises')
                return { contents: await readFile(args.path, 'utf8'), loader: 'text' }
              })
            },
          },
        ],
        loader: { '.css': 'text' },
        write: false,
      })

      server.on('request', (request, response) => {
        if (request.url === '/') {
          response.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'content-security-policy': MANAGER_WEB_CSP,
          })
          response.end(
            '<!doctype html><html data-theme="dark" data-cordisx-app-theme="dark"><head><meta charset="utf-8"><link rel="stylesheet" href="/fixture.css"></head><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>',
          )
        } else if (request.url === '/fixture.css') {
          response.writeHead(200, { 'content-type': 'text/css; charset=utf-8' })
          response.end(FIXTURE_STYLES)
        } else if (request.url === '/fixture.js') {
          response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
          response.end(bundle.outputFiles[0]!.contents)
        } else {
          response.writeHead(404)
          response.end()
        }
      })

      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      const launched = launchChrome(chrome!, directory)
      browser = launched.browser
      cdp = await CdpClient.connect(await waitForChromeTarget(directory, browser, launched.stderr))
      await cdp.send('Page.enable')
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 960,
        height: 480,
        deviceScaleFactor: 2,
        mobile: false,
      })
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` })

      await expect.poll(() => cdp!.evaluate('globalThis.__mounted === true'), { timeout: 15_000 }).toBe(true)
      await expect.poll(
        () =>
          cdp!.evaluate(`(() => {
            const ta = document.querySelector('textarea[aria-label="Composer"]');
            const shikitor = document.querySelector('.shikitor.shikitor--attached');
            return Boolean(ta && shikitor && shikitor.dataset.shikitorRenderMode === 'less-dom');
          })()`),
        { timeout: 15_000 },
      ).toBe(true)

      const waitFrames = () =>
        cdp!.evaluate(
          'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 60))))',
        )

      for (const theme of ['dark', 'light'] as const) {
        await cdp.evaluate(`globalThis.__setTheme(${JSON.stringify(theme)})`)
        await waitFrames()

        // --- Bug 1: Long soft-wrapped line in less-dom mode (ASCII + CJK + resize + vertical scroll) ---
        const longLine =
          '这是一段非常长的混合测试文本用來验证软换行时的光标位置 accuracy across multiple wrapped visual rows with continuouswordsthatwrapanywhere1234567890abcdefghijklmnopqrstuvwxyz'
        await cdp.evaluate(`(() => {
          globalThis.__setStageWidth(460);
          globalThis.__setValue(${JSON.stringify(longLine)});
        })()`)
        await waitFrames()

        for (const offset of [0, 35, 72, 115, longLine.length]) {
          await cdp.evaluate(`(() => {
            globalThis.__editorHandle.current.focus({ preventScroll: true });
            globalThis.__editorHandle.current.setSelection(${offset}, ${offset});
          })()`)
          await waitFrames()
          const sample = (await cdp.evaluate(`globalThis.__probeCaret(${offset})`)) as CaretSample
          expect(sample.violations).toBe(0)
          expect(sample.renderMode).toBe('less-dom')
          expect(sample.nativeText).toBe('true')
          expect(sample.visibleInContainer).toBe(true)
          expect(sample.dx).toBeLessThanOrEqual(2)
          expect(sample.dy).toBeLessThanOrEqual(2)
        }

        // Resize container narrower (with room to grow) -> cursor must re-wrap accurately without disappearing.
        await cdp.evaluate(`(() => {
          globalThis.__setMaxHeight(260);
          globalThis.__setStageWidth(320);
        })()`)
        await waitFrames()
        const afterResize = (await cdp.evaluate(`globalThis.__probeCaret(${longLine.length})`)) as CaretSample
        expect(afterResize.dx).toBeLessThanOrEqual(2)
        expect(afterResize.dy).toBeLessThanOrEqual(2)
        expect(afterResize.visibleInContainer, JSON.stringify(afterResize)).toBe(true)

        // Vertical scroll overflow (10 lines capped at maxHeight=96px).
        const tenLines = Array.from({ length: 10 }, (_, idx) => `Line ${idx + 1}: 内容测试`).join('\n')
        await cdp.evaluate(`(() => {
          globalThis.__setStageWidth(460);
          globalThis.__setMaxHeight(96);
          globalThis.__setValue(${JSON.stringify(tenLines)});
        })()`)
        await waitFrames()
        await cdp.evaluate(`(() => {
          const ta = document.querySelector('textarea[aria-label="Composer"]');
          globalThis.__editorHandle.current.focus({ preventScroll: true });
          globalThis.__editorHandle.current.setSelection(ta.value.length, ta.value.length);
          ta.scrollTop = ta.scrollHeight;
          ta.dispatchEvent(new Event('scroll'));
        })()`)
        await waitFrames()
        const scrolledSample = (await cdp.evaluate(`globalThis.__probeCaret(${tenLines.length})`)) as CaretSample
        expect(scrolledSample.visibleInContainer).toBe(true)
        expect(scrolledSample.dx).toBeLessThanOrEqual(2)
        expect(scrolledSample.dy).toBeLessThanOrEqual(2)

        // --- Bug 2: Shift+Enter trailing newlines, empty middle lines, line after soft-wrapped line ---
        await cdp.evaluate(`(() => {
          globalThis.__setMaxHeight(180);
          globalThis.__setValue('hello');
        })()`)
        await waitFrames()
        await cdp.evaluate(`(() => {
          const ta = document.querySelector('textarea[aria-label="Composer"]');
          globalThis.__editorHandle.current.focus({ preventScroll: true });
          globalThis.__editorHandle.current.setSelection(5, 5);
          ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }));
        })()`)
        // Check synchronously after first Shift+Enter AND after settle.
        const shiftEnter1Immediate = (await cdp.evaluate('globalThis.__probeCaret(6)')) as CaretSample
        expect(shiftEnter1Immediate.dx).toBeLessThanOrEqual(2)
        expect(shiftEnter1Immediate.dy).toBeLessThanOrEqual(2)
        await waitFrames()
        const shiftEnter1Settled = (await cdp.evaluate('globalThis.__probeCaret(6)')) as CaretSample
        expect(shiftEnter1Settled.dx).toBeLessThanOrEqual(2)
        expect(shiftEnter1Settled.dy).toBeLessThanOrEqual(2)

        // Second consecutive Shift+Enter -> must advance to line 3 (not lag on line 2).
        await cdp.evaluate(`(() => {
          const ta = document.querySelector('textarea[aria-label="Composer"]');
          ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }));
        })()`)
        await waitFrames()
        const shiftEnter2 = (await cdp.evaluate('globalThis.__probeCaret(7)')) as CaretSample
        expect(shiftEnter2.dx).toBeLessThanOrEqual(2)
        expect(shiftEnter2.dy).toBeLessThanOrEqual(2)
        expect(shiftEnter2.cursorTop).toBeGreaterThan(shiftEnter1Settled.cursorTop + 15)

        // Empty middle line ("hello\n\nworld", offset 6).
        await cdp.evaluate(`globalThis.__setValue('hello\\n\\nworld')`)
        await waitFrames()
        await cdp.evaluate('globalThis.__editorHandle.current.setSelection(6, 6)')
        await waitFrames()
        const emptyMiddle = (await cdp.evaluate('globalThis.__probeCaret(6)')) as CaretSample
        expect(emptyMiddle.dx).toBeLessThanOrEqual(2)
        expect(emptyMiddle.dy).toBeLessThanOrEqual(2)

        // Logical line after a soft-wrapped line.
        const wrappedThenLine2 =
          'This preceding line is intentionally long enough to soft-wrap across two visual rows inside the composer\nhello'
        await cdp.evaluate(`globalThis.__setValue(${JSON.stringify(wrappedThenLine2)})`)
        await waitFrames()
        for (const offset of [wrappedThenLine2.indexOf('\n') + 1, wrappedThenLine2.length]) {
          await cdp.evaluate(`globalThis.__editorHandle.current.setSelection(${offset}, ${offset})`)
          await waitFrames()
          const afterWrapped = (await cdp.evaluate(`globalThis.__probeCaret(${offset})`)) as CaretSample
          expect(afterWrapped.visibleInContainer).toBe(true)
          expect(afterWrapped.dx).toBeLessThanOrEqual(2)
          expect(afterWrapped.dy).toBeLessThanOrEqual(2)
        }

        // --- Bug 3: Folded inline quote pills + typing transitions + wrapped pill lines + Shift+Enter ---
        const q1 = '[[quote:230e780e-88e1-4f48-a417-10d734a9ac20]]'
        const q2 = '[[quote:9f8c7b6a-5432-4109-8765-43210fedcba9]]'

        // Transition from plain less-dom -> single quote pill and immediately set selection to pill end.
        await cdp.evaluate(`(() => {
          globalThis.__setValue(${JSON.stringify(q1)});
        })()`)
        await cdp.evaluate(`(() => {
          globalThis.__editorHandle.current.focus({ preventScroll: true });
          globalThis.__editorHandle.current.setSelection(${q1.length}, ${q1.length});
        })()`)
        await expect.poll(
          () =>
            cdp!.evaluate(`(() => {
              const out = document.querySelector('.shikitor-output');
              const pill = document.querySelector('.cxr-md-inline-pill.shikitor-inline-replacement');
              return Boolean(out && out.dataset.renderKind === 'html' && pill && pill.getBoundingClientRect().width >= 48);
            })()`),
          { timeout: 10_000 },
        ).toBe(true)
        await waitFrames()
        const singlePillEnd = (await cdp.evaluate(`globalThis.__probeCaret(${q1.length})`)) as CaretSample
        expect(singlePillEnd.renderKind).toBe('html')
        expect(singlePillEnd.visibleInContainer).toBe(true)
        expect(singlePillEnd.dx).toBeLessThanOrEqual(2)
        expect(singlePillEnd.dy).toBeLessThanOrEqual(2)

        // Two pills + wrapped CJK/ASCII text + live typing (checking immediate frame AND settled frame).
        const multiPillWrapped = `前文 ${q1} 中间 ${q2} 继续输入一段会自动软换行到第二行的中文和 English 混合内容`
        await cdp.evaluate(`globalThis.__setValue(${JSON.stringify(multiPillWrapped)})`)
        await waitFrames()

        const p1Start = multiPillWrapped.indexOf(q1)
        const p1End = p1Start + q1.length
        const p2Start = multiPillWrapped.indexOf(q2)
        const p2End = p2Start + q2.length
        for (const offset of [0, p1Start, p1End, p2Start, p2End, multiPillWrapped.length]) {
          await cdp.evaluate(`globalThis.__editorHandle.current.setSelection(${offset}, ${offset})`)
          await waitFrames()
          const pillSample = (await cdp.evaluate(`globalThis.__probeCaret(${offset})`)) as CaretSample
          expect(pillSample.visibleInContainer).toBe(true)
          expect(pillSample.dx).toBeLessThanOrEqual(2)
          expect(pillSample.dy).toBeLessThanOrEqual(2)
        }

        // Type live characters at the end of the wrapped pill line -> NEVER jump rightward or let hidden textarea scrollTop drift!
        const liveTypingChecks = (await cdp.evaluate(`(() => {
          const ta = document.querySelector('textarea[aria-label="Composer"]');
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
          const results = [];
          for (const ch of ['x', 'y', 'z']) {
            const next = ta.value + ch;
            setter.call(ta, next);
            ta.setSelectionRange(next.length, next.length);
            // Simulate Chromium auto-scrolling the hidden textarea when raw [[quote:...]] tokens exceed collapsed output height.
            ta.scrollTop = 12;
            ta.dispatchEvent(new Event('scroll'));
            ta.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ch }));
            const shikitor = document.querySelector('.shikitor.shikitor--attached');
            const containerRect = shikitor.querySelector('.shikitor-container').getBoundingClientRect();
            const cursorRect = shikitor.querySelector('.shikitor-cursor').getBoundingClientRect();
            results.push({
              clippedRight: cursorRect.right > containerRect.right + 1,
              cursorTop: cursorRect.top - containerRect.top,
              cursorLeft: cursorRect.left - containerRect.left,
              scrollTop: ta.scrollTop,
            });
          }
          return results;
        })()`)) as Array<{ clippedRight: boolean; cursorTop: number; cursorLeft: number; scrollTop: number }>
        for (const item of liveTypingChecks) {
          expect(item.clippedRight).toBe(false)
          expect(item.cursorTop).toBeGreaterThan(15)
          expect(item.scrollTop).toBe(0)
        }
        await waitFrames()
        const afterLiveTyping = (await cdp.evaluate('globalThis.__probeCaret()')) as CaretSample
        expect(afterLiveTyping.visibleInContainer).toBe(true)
        expect(afterLiveTyping.dx).toBeLessThanOrEqual(2)
        expect(afterLiveTyping.dy).toBeLessThanOrEqual(2)

        // Shift+Enter after a soft-wrapped line with pills (must NOT stick on row 2 or shift up by phantom scrollTop).
        await cdp.evaluate(`(() => {
          const ta = document.querySelector('textarea[aria-label="Composer"]');
          ta.setSelectionRange(ta.value.length, ta.value.length);
          ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }));
        })()`)
        await waitFrames()
        const afterPillShiftEnter = (await cdp.evaluate('globalThis.__probeCaret()')) as CaretSample
        expect(afterPillShiftEnter.visibleInContainer).toBe(true)
        expect(afterPillShiftEnter.dx).toBeLessThanOrEqual(2)
        expect(afterPillShiftEnter.dy).toBeLessThanOrEqual(2)
        expect(afterPillShiftEnter.cursorTop).toBeGreaterThan(afterLiveTyping.cursorTop + 15)

        // Moving back to row-1 pill after typing/Shift+Enter must keep cursor visible inside container (no phantom -12px shift).
        await cdp.evaluate(`globalThis.__editorHandle.current.setSelection(${p1End}, ${p1End})`)
        await waitFrames()
        const backToRow1Pill = (await cdp.evaluate(`globalThis.__probeCaret(${p1End})`)) as CaretSample
        expect(backToRow1Pill.visibleInContainer).toBe(true)
        expect(backToRow1Pill.dx).toBeLessThanOrEqual(2)
        expect(backToRow1Pill.dy).toBeLessThanOrEqual(2)

        // Editing BEFORE a pill must keep caret aligned without jumping to raw token width.
        const beforePillDraft = `abc ${q1} tail`
        await cdp.evaluate(`globalThis.__setValue(${JSON.stringify(beforePillDraft)})`)
        await waitFrames()
        await cdp.evaluate(`(() => {
          const ta = document.querySelector('textarea[aria-label="Composer"]');
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
          const next = 'Z' + ta.value;
          setter.call(ta, next);
          ta.setSelectionRange(1, 1);
          ta.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'Z' }));
        })()`)
        await waitFrames()
        const afterBeforePillEdit = (await cdp.evaluate('globalThis.__probeCaret(1)')) as CaretSample
        expect(afterBeforePillEdit.visibleInContainer).toBe(true)
        expect(afterBeforePillEdit.dx).toBeLessThanOrEqual(2)
        expect(afterBeforePillEdit.dy).toBeLessThanOrEqual(2)

        // Zero CSP violations across all interactions.
        expect(afterBeforePillEdit.violations).toBe(0)
      }

      // --- IME Composition Alignment across narrow pills (dx < 0), wide pills (dx > 0), and multi-line drift (dy !== 0) ---
      interface ImeProbeSample {
        readonly taLeft: number
        readonly taTop: number
        readonly nativeAnchorX: number
        readonly nativeAnchorY: number
        readonly visualAnchorClientX: number
        readonly visualAnchorClientY: number
        readonly errX: number
        readonly errY: number
        readonly tx: number
        readonly ty: number
        readonly transform: string
        readonly imeAligned: string
        readonly wrapperOverflow: string
        readonly pillBackground: string
        readonly shikitorZIndex: number
        readonly taZIndex: number
        readonly violations: number
      }

      const waitForPillCount = (count: number) =>
        expect.poll(
          () =>
            cdp!.evaluate(`(() => {
              const out = document.querySelector('.shikitor-output');
              const pills = document.querySelectorAll('.cxr-md-inline-pill.shikitor-inline-replacement');
              return Boolean(out && out.dataset.renderKind === 'html' && pills.length === ${count});
            })()`),
          { timeout: 10_000 },
        ).toBe(true)

      const qBug = '[[quote:557c3025-6669-418a-93d6-2b1e7e2999a8]]'
      const q1 = '[[quote:230e780e-88e1-4f48-a417-10d734a9ac20]]'
      const q2 = '[[quote:9f8c7b6a-5432-4109-8765-43210fedcba9]]'

      // 1. Exact user repro: single folded quote pill narrower than raw token (dx < 0), plus border-only pill check.
      await cdp.evaluate(`(() => {
        globalThis.__setTheme('light');
        globalThis.__setStageWidth(640);
        globalThis.__setMaxHeight(180);
        globalThis.__setValue(${JSON.stringify(qBug)});
      })()`)
      await waitForPillCount(1)
      await waitFrames()
      await cdp.evaluate(`(() => {
        globalThis.__editorHandle.current.focus({ preventScroll: true });
        globalThis.__editorHandle.current.setSelection(${qBug.length}, ${qBug.length});
        const ta = document.querySelector('textarea[aria-label="Composer"]');
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Process', keyCode: 229, bubbles: true }));
      })()`)
      const preAligned = (await cdp.evaluate(`globalThis.__probeImeAlignment(${qBug.length})`)) as ImeProbeSample
      expect(preAligned.violations).toBe(0)
      expect(preAligned.pillBackground).toBe('rgba(0, 0, 0, 0)')
      expect(preAligned.shikitorZIndex).toBeGreaterThan(preAligned.taZIndex)
      expect(preAligned.imeAligned).toBe('true')
      expect(preAligned.wrapperOverflow).toBe('clip')
      expect(preAligned.tx).toBeLessThan(-20)
      expect(preAligned.errX).toBeLessThanOrEqual(2)
      expect(preAligned.errY).toBeLessThanOrEqual(2)

      await cdp.send('Input.imeSetComposition', { text: "s'd'sa'da's", selectionStart: 11, selectionEnd: 11 })
      await waitFrames()
      const singlePillIme = (await cdp.evaluate(`globalThis.__probeImeAlignment(${qBug.length})`)) as ImeProbeSample
      const singlePillCaret = (await cdp.evaluate('globalThis.__probeCaret()')) as CaretSample
      expect(singlePillIme.violations).toBe(0)
      expect(singlePillIme.imeAligned).toBe('true')
      expect(singlePillIme.tx).toBeLessThan(-20)
      expect(singlePillIme.errX).toBeLessThanOrEqual(2)
      expect(singlePillIme.errY).toBeLessThanOrEqual(2)
      expect(singlePillCaret.dx).toBeLessThanOrEqual(2)
      expect(singlePillCaret.dy).toBeLessThanOrEqual(2)

      // Commit composition via Input.insertText -> transform & data attribute reset cleanly.
      await cdp.send('Input.insertText', { text: '是的撒打算' })
      await waitFrames()
      const afterCommit = (await cdp.evaluate('globalThis.__probeImeAlignment()')) as ImeProbeSample
      const afterCommitCaret = (await cdp.evaluate('globalThis.__probeCaret()')) as CaretSample
      expect(afterCommit.violations).toBe(0)
      expect(afterCommit.transform).toBe('')
      expect(afterCommit.imeAligned).toBe('')
      expect(afterCommitCaret.dx).toBeLessThanOrEqual(2)
      expect(afterCommitCaret.dy).toBeLessThanOrEqual(2)

      // 2. Two folded quote pills (larger negative dx on same row) + reset on pointerdown capture.
      const twoPills = `${q1} ${q2} `
      await cdp.evaluate(`(() => {
        globalThis.__setStageWidth(880);
        globalThis.__setValue(${JSON.stringify(twoPills)});
      })()`)
      await waitForPillCount(2)
      await waitFrames()
      await cdp.evaluate(`(() => {
        globalThis.__editorHandle.current.focus({ preventScroll: true });
        globalThis.__editorHandle.current.setSelection(${twoPills.length}, ${twoPills.length});
      })()`)
      await cdp.send('Input.imeSetComposition', { text: 'nihao', selectionStart: 5, selectionEnd: 5 })
      await waitFrames()
      const twoPillsIme = (await cdp.evaluate(`globalThis.__probeImeAlignment(${twoPills.length})`)) as ImeProbeSample
      expect(twoPillsIme.violations).toBe(0)
      expect(twoPillsIme.imeAligned).toBe('true')
      expect(twoPillsIme.tx).toBeLessThan(-100)
      expect(twoPillsIme.errX).toBeLessThanOrEqual(2)
      expect(twoPillsIme.errY).toBeLessThanOrEqual(2)

      await cdp.evaluate(`(() => {
        const wrapper = document.querySelector('.cxr-markdown-editor');
        wrapper.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
      })()`)
      const afterPointerDown =
        (await cdp.evaluate(`globalThis.__probeImeAlignment(${twoPills.length})`)) as ImeProbeSample
      expect(afterPointerDown.transform).toBe('')
      expect(afterPointerDown.imeAligned).toBe('')
      await cdp.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 })
      await waitFrames()

      // 3. Short token with wide pill (dx > 0).
      const widePill = '[[q:1]]'
      await cdp.evaluate(`(() => {
        globalThis.__setStageWidth(640);
        globalThis.__setValue(${JSON.stringify(widePill)});
      })()`)
      await waitForPillCount(1)
      await waitFrames()
      await cdp.evaluate(`(() => {
        globalThis.__editorHandle.current.focus({ preventScroll: true });
        globalThis.__editorHandle.current.setSelection(${widePill.length}, ${widePill.length});
      })()`)
      await cdp.send('Input.imeSetComposition', { text: 'ceshi', selectionStart: 5, selectionEnd: 5 })
      await waitFrames()
      const widePillIme = (await cdp.evaluate(`globalThis.__probeImeAlignment(${widePill.length})`)) as ImeProbeSample
      const widePillCaret = (await cdp.evaluate('globalThis.__probeCaret()')) as CaretSample
      expect(widePillIme.violations).toBe(0)
      expect(widePillIme.imeAligned).toBe('true')
      expect(widePillIme.tx).toBeGreaterThan(50)
      expect(widePillIme.errX).toBeLessThanOrEqual(2)
      expect(widePillIme.errY).toBeLessThanOrEqual(2)
      expect(widePillCaret.dx).toBeLessThanOrEqual(2)
      expect(widePillCaret.dy).toBeLessThanOrEqual(2)
      await cdp.send('Input.insertText', { text: '测试' })
      await waitFrames()

      // 4a. Multi-line vertical drift (dy < 0): native line 1 wraps 2 rows, visual line 1 fits 1 row.
      const multiLineNeg = `${q1} ${q2}\n`
      await cdp.evaluate(`(() => {
        globalThis.__setStageWidth(440);
        globalThis.__setValue(${JSON.stringify(multiLineNeg)});
      })()`)
      await waitForPillCount(2)
      await waitFrames()
      await cdp.evaluate(`(() => {
        globalThis.__editorHandle.current.focus({ preventScroll: true });
        globalThis.__editorHandle.current.setSelection(${multiLineNeg.length}, ${multiLineNeg.length});
      })()`)
      await cdp.send('Input.imeSetComposition', { text: 'hang2', selectionStart: 5, selectionEnd: 5 })
      await waitFrames()
      const multiNegIme =
        (await cdp.evaluate(`globalThis.__probeImeAlignment(${multiLineNeg.length})`)) as ImeProbeSample
      const multiNegCaret = (await cdp.evaluate('globalThis.__probeCaret()')) as CaretSample
      expect(multiNegIme.violations).toBe(0)
      expect(multiNegIme.imeAligned).toBe('true')
      expect(multiNegIme.ty).toBeLessThan(-10)
      expect(multiNegIme.errX).toBeLessThanOrEqual(2)
      expect(multiNegIme.errY).toBeLessThanOrEqual(2)
      expect(multiNegCaret.dx).toBeLessThanOrEqual(2)
      expect(multiNegCaret.dy).toBeLessThanOrEqual(2)
      await cdp.send('Input.insertText', { text: '行二' })
      await waitFrames()

      // 4b. Multi-line vertical drift (dy > 0): visual wide pills wrap 2 rows, native short tokens fit 1 row.
      const multiLinePos = '[[q:1]] [[q:2]]\n'
      await cdp.evaluate(`(() => {
        globalThis.__setStageWidth(320);
        globalThis.__setValue(${JSON.stringify(multiLinePos)});
      })()`)
      await waitForPillCount(2)
      await waitFrames()
      await cdp.evaluate(`(() => {
        globalThis.__editorHandle.current.focus({ preventScroll: true });
        globalThis.__editorHandle.current.setSelection(${multiLinePos.length}, ${multiLinePos.length});
      })()`)
      await cdp.send('Input.imeSetComposition', { text: 'hang2', selectionStart: 5, selectionEnd: 5 })
      await waitFrames()
      const multiPosIme =
        (await cdp.evaluate(`globalThis.__probeImeAlignment(${multiLinePos.length})`)) as ImeProbeSample
      const multiPosCaret = (await cdp.evaluate('globalThis.__probeCaret()')) as CaretSample
      expect(multiPosIme.violations).toBe(0)
      expect(multiPosIme.imeAligned).toBe('true')
      expect(multiPosIme.ty).toBeGreaterThan(10)
      expect(multiPosIme.errX).toBeLessThanOrEqual(2)
      expect(multiPosIme.errY).toBeLessThanOrEqual(2)
      expect(multiPosCaret.dx).toBeLessThanOrEqual(2)
      expect(multiPosCaret.dy).toBeLessThanOrEqual(2)
      await cdp.send('Input.insertText', { text: '行二' })
      await waitFrames()
      const finalIme = (await cdp.evaluate('globalThis.__probeImeAlignment()')) as ImeProbeSample
      expect(finalIme.transform).toBe('')
      expect(finalIme.imeAligned).toBe('')
      expect(finalIme.violations).toBe(0)
    } finally {
      await cdp?.close()
      if (browser !== undefined) await stopChrome(browser)
      server.closeAllConnections()
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
      await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  },
  90_000,
)
