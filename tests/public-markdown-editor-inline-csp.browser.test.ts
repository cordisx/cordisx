import { accessSync, constants } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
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
  --cx-primary: #c7ccd4;
  --cx-primary-text: #17191c;
  --cx-hover: rgb(199 204 212 / 14%);
  --cx-focus: #c7ccd4;
  --cx-shadow: rgb(0 0 0 / 55%);
}
:root[data-theme="light"] {
  --cx-surface: #f8fafc;
  --cx-surface-raised: #ffffff;
  --cx-text: #18212f;
  --cx-muted: #526071;
  --cx-border: rgb(24 33 47 / 18%);
  --cx-primary: #3d4755;
  --cx-primary-text: #ffffff;
  --cx-hover: rgb(61 71 85 / 10%);
  --cx-focus: #245fba;
  --cx-shadow: rgb(15 23 42 / 24%);
}
html, body {
  margin: 0;
  padding: 0;
  background: var(--cx-surface);
  color: var(--cx-text);
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", "Segoe UI", sans-serif;
  font-size: 14px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
.stage {
  padding: 28px;
  max-width: 680px;
}
.composer-card {
  border: 1px solid var(--cx-border);
  border-radius: 16px;
  background: var(--cx-surface-raised);
  padding: 12px 14px 10px;
  box-shadow: 0 8px 24px color-mix(in srgb, var(--cx-shadow) 24%, transparent);
}
.composer-footer {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-top: 8px;
  padding-top: 6px;
  border-top: 1px solid var(--cx-border);
  color: var(--cx-muted);
  font-size: 12px;
}
`

interface InlinePillProbeResult {
  readonly violations: Array<{ readonly directive: string; readonly blockedURI: string }>
  readonly pillWidth: number
  readonly pillHeight: number
  readonly pillRight: number
  readonly pillTop: number
  readonly pillBottom: number
  readonly cssVarSize: string
  readonly cssVarBlockSize: string
  readonly dataWidth: string
  readonly dataHeight: string
  readonly caretLeft: number
  readonly caretDriftPx: number
  readonly beforeTextCenterY: number
  readonly afterTextCenterY: number
  readonly pillCenterY: number
  readonly renderKind: string
  readonly textareaCaretColor: string
}

it.skipIf(chrome === undefined)(
  'renders Shikitor inline quote pills at full readable width with zero CSP violations under Web Manager CSP',
  async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'cordisx-inline-pill-csp-'))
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
                sample: event.sample,
              });
            });

            const TOKEN = '[[quote:q-csp-1]]';
            const INITIAL = '请帮我看下 ' + TOKEN + ' 的具体内容和后续计划';
            const START = INITIAL.indexOf(TOKEN);
            const END = START + TOKEN.length;

            function Harness() {
              const [value, setValue] = useState(INITIAL);
              const editorRef = useRef(null);
              globalThis.__editorHandle = editorRef;
              globalThis.__setTheme = theme => {
                document.documentElement.dataset.theme = theme;
                document.documentElement.dataset.cordisxAppTheme = theme;
              };
              const tokenStart = value.indexOf(TOKEN);
              const replacements = tokenStart >= 0
                ? [{
                    id: 'q-csp-1',
                    start: tokenStart,
                    end: tokenStart + TOKEN.length,
                    prefix: '❝',
                    label: '交给原开发对话更新技能和经验文',
                    title: '交给原开发对话更新技能和经验文档',
                    tone: 'quote',
                    removable: true,
                    interaction: 'atomic',
                  }]
                : [];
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
                    placeholder: '输入消息…',
                    'aria-label': 'Message',
                    inlineReplacements: replacements,
                  }),
                  React.createElement(
                    'div',
                    { className: 'composer-footer' },
                    React.createElement('span', null, 'CordisX Web Manager · Strict CSP'),
                    React.createElement('span', null, 'Enter 发送 · Shift+Enter 换行'),
                  ),
                ),
              );
            }

            createRoot(document.getElementById('root')).render(React.createElement(Harness));
            globalThis.__pillEndOffset = END;
            globalThis.__mounted = true;
          `,
          resolveDir: process.cwd(),
          sourcefile: 'inline-pill-csp-fixture.tsx',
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
        width: 720,
        height: 240,
        deviceScaleFactor: 2,
        mobile: false,
      })
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` })

      await expect.poll(() => cdp!.evaluate('globalThis.__mounted === true'), { timeout: 15_000 }).toBe(true)
      await expect.poll(
        () =>
          cdp!.evaluate(`(() => {
            const pill = document.querySelector('.cxr-md-inline-pill.shikitor-inline-replacement');
            const out = document.querySelector('.shikitor-output');
            return Boolean(pill && out && out.dataset.renderKind === 'html' && pill.getBoundingClientRect().width >= 140);
          })()`),
        { timeout: 15_000 },
      ).toBe(true)

      const measureState = async (theme: 'dark' | 'light'): Promise<InlinePillProbeResult> => {
        await cdp!.evaluate(`(() => {
          globalThis.__setTheme(${JSON.stringify(theme)});
          const handle = globalThis.__editorHandle?.current;
          handle?.focus({ preventScroll: true });
          handle?.setSelection(globalThis.__pillEndOffset, globalThis.__pillEndOffset);
        })()`)
        await new Promise(resolve => setTimeout(resolve, 250))
        const result = (await cdp!.evaluate(`(() => {
          const pill = document.querySelector('.cxr-md-inline-pill.shikitor-inline-replacement');
          const out = document.querySelector('.shikitor-output');
          const cursor = document.querySelector('.shikitor-cursor');
          const line = document.querySelector('.shikitor-output-line[data-line="1"]');
          const pillRect = pill.getBoundingClientRect();
          const cursorRect = cursor.getBoundingClientRect();
          const computed = getComputedStyle(pill);
          const findTextRect = needle => {
            const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
            let node;
            while ((node = walker.nextNode())) {
              if (node.parentElement?.closest('[data-shikitor-inline-replacement]')) continue;
              const idx = node.textContent.indexOf(needle);
              if (idx >= 0) {
                const range = document.createRange();
                range.setStart(node, idx);
                range.setEnd(node, idx + 1);
                return range.getBoundingClientRect();
              }
            }
            return null;
          };
          const beforeRect = findTextRect('看');
          const afterRect = findTextRect('的');
          return {
            violations: globalThis.__violations,
            pillWidth: Math.round(pillRect.width * 10) / 10,
            pillHeight: Math.round(pillRect.height * 10) / 10,
            pillRight: Math.round(pillRect.right * 10) / 10,
            pillTop: Math.round(pillRect.top * 10) / 10,
            pillBottom: Math.round(pillRect.bottom * 10) / 10,
            cssVarSize: computed.getPropertyValue('--shikitor-inline-replacement-size').trim(),
            cssVarBlockSize: computed.getPropertyValue('--shikitor-inline-replacement-block-size').trim(),
            dataWidth: pill.dataset.cxInlineWidth ?? '',
            dataHeight: pill.dataset.cxInlineHeight ?? '',
            caretLeft: Math.round(cursorRect.left * 10) / 10,
            caretDriftPx: Math.round(Math.abs(cursorRect.left - pillRect.right) * 10) / 10,
            beforeTextCenterY: beforeRect ? Math.round((beforeRect.top + beforeRect.height / 2) * 10) / 10 : -1,
            afterTextCenterY: afterRect ? Math.round((afterRect.top + afterRect.height / 2) * 10) / 10 : -1,
            pillCenterY: Math.round((pillRect.top + pillRect.height / 2) * 10) / 10,
            renderKind: out?.dataset.renderKind ?? '',
            textareaCaretColor: getComputedStyle(document.querySelector('textarea.cxr-markdown-editor__input')).caretColor,
          };
        })()`)) as InlinePillProbeResult

        const captureDir = process.env.CORDISX_CAPTURE_INLINE_PILL_DIR
        if (captureDir) {
          await mkdir(captureDir, { recursive: true })
          const shot = (await cdp!.send('Page.captureScreenshot', { format: 'png' })) as { data: string }
          await writeFile(
            path.join(captureDir, `shikitor-inline-pill-${theme}-2x.png`),
            Buffer.from(shot.data, 'base64'),
          )
        }
        return result
      }

      for (const theme of ['dark', 'light'] as const) {
        const metrics = await measureState(theme)
        expect(metrics.violations).toEqual([])
        expect(metrics.renderKind).toBe('html')
        expect(metrics.textareaCaretColor).toBe('rgba(0, 0, 0, 0)')
        expect(metrics.pillWidth).toBeGreaterThanOrEqual(140)
        expect(metrics.pillHeight).toBeGreaterThanOrEqual(20)
        expect(metrics.cssVarSize).toBe(metrics.dataWidth)
        expect(metrics.cssVarBlockSize).toBe(metrics.dataHeight)
        expect(metrics.caretDriftPx).toBeLessThanOrEqual(1)
        expect(Math.abs(metrics.pillCenterY - metrics.beforeTextCenterY)).toBeLessThanOrEqual(3)
        expect(Math.abs(metrics.pillCenterY - metrics.afterTextCenterY)).toBeLessThanOrEqual(3)
      }

      // Verify typing / updating value & re-rendering inline replacements keeps 0 CSP violations.
      await cdp.evaluate(`(() => {
        const input = document.querySelector('textarea.cxr-markdown-editor__input');
        const nextValue = '更新前文 ' + input.value;
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        setter.call(input, nextValue);
        input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
      })()`)
      await new Promise(resolve => setTimeout(resolve, 250))
      const afterUpdate = (await cdp.evaluate(`(() => {
        const pill = document.querySelector('.cxr-md-inline-pill.shikitor-inline-replacement');
        const rect = pill?.getBoundingClientRect();
        return {
          violations: globalThis.__violations,
          width: rect ? Math.round(rect.width * 10) / 10 : 0,
          height: rect ? Math.round(rect.height * 10) / 10 : 0,
        };
      })()`)) as { violations: unknown[]; width: number; height: number }
      expect(afterUpdate.violations).toEqual([])
      expect(afterUpdate.width).toBeGreaterThanOrEqual(140)
      expect(afterUpdate.height).toBeGreaterThanOrEqual(20)
    } finally {
      await cdp?.close()
      if (browser !== undefined) await stopChrome(browser)
      server.closeAllConnections()
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
      await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  },
  60_000,
)

interface CaretProbeResult {
  readonly violations: Array<{ readonly directive: string; readonly blockedURI: string }>
  readonly renderMode: string
  readonly nativeText: string
  readonly textareaCaretColor: string
  readonly textareaColor: string
  readonly cursorAfterVisibility: string
  readonly cursorAfterBg: string
  readonly cursorWidth: number
  readonly cursorHeight: number
  readonly selectionBg: string
  readonly selectionRange: [number, number]
  readonly fallbackShikitorDisplay: string
  readonly fallbackCaretColor: string
}

it.skipIf(chrome === undefined)(
  'renders only Shikitor custom caret in less-dom mode and restores native caret on fallback across dark and light themes',
  async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'cordisx-single-caret-'))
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

            function Harness() {
              const [value, setValue] = useState('hello **world** 你好');
              const editorRef = useRef(null);
              globalThis.__editorHandle = editorRef;
              globalThis.__setTheme = theme => {
                document.documentElement.dataset.theme = theme;
                document.documentElement.dataset.cordisxAppTheme = theme;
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
                    placeholder: '输入消息…',
                    'aria-label': '消息',
                  }),
                ),
              );
            }

            createRoot(document.getElementById('root')).render(React.createElement(Harness));
            globalThis.__mounted = true;
          `,
          resolveDir: process.cwd(),
          sourcefile: 'single-caret-fixture.tsx',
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
        width: 720,
        height: 240,
        deviceScaleFactor: 2,
        mobile: false,
      })
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` })

      await expect.poll(() => cdp!.evaluate('globalThis.__mounted === true'), { timeout: 15_000 }).toBe(true)
      await expect.poll(
        () =>
          cdp!.evaluate(`(() => {
            const ta = document.querySelector('textarea[aria-label="消息"]');
            const shikitor = document.querySelector('.shikitor.shikitor--attached');
            return Boolean(ta && shikitor && shikitor.dataset.shikitorRenderMode === 'less-dom' && ta.dataset.cordisxEditorNativeText === 'true');
          })()`),
        { timeout: 15_000 },
      ).toBe(true)

      const expectedTextColor: Record<'dark' | 'light', string> = {
        dark: 'rgb(238, 240, 243)',
        light: 'rgb(24, 33, 47)',
      }
      const captureDir = process.env.CORDISX_CAPTURE_CARET_DIR

      for (const theme of ['dark', 'light'] as const) {
        await cdp.evaluate(`(() => {
          globalThis.__setTheme(${JSON.stringify(theme)});
          const ta = document.querySelector('textarea[aria-label="消息"]');
          delete ta.dataset.cordisxEditorFallback;
          globalThis.__editorHandle?.current?.focus({ preventScroll: true });
          globalThis.__editorHandle?.current?.setSelection(5, 5);
        })()`)
        await new Promise(resolve => setTimeout(resolve, 120))

        if (captureDir) {
          await mkdir(captureDir, { recursive: true })
          const shot = (await cdp.send('Page.captureScreenshot', { format: 'png' })) as { data: string }
          await writeFile(
            path.join(captureDir, `shikitor-single-caret-${theme}-2x.png`),
            Buffer.from(shot.data, 'base64'),
          )
        }

        const probe = (await cdp.evaluate(`(() => {
          const ta = document.querySelector('textarea[aria-label="消息"]');
          const shikitor = document.querySelector('.shikitor.shikitor--attached');
          const cursor = shikitor.querySelector('.shikitor-cursor');
          const taStyle = getComputedStyle(ta);
          const cursorRect = cursor.getBoundingClientRect();
          const cursorAfter = getComputedStyle(cursor, '::after');
          const selectionStyle = getComputedStyle(ta, '::selection');

          globalThis.__editorHandle?.current?.setSelection(0, 5);
          const selectionRange = [ta.selectionStart, ta.selectionEnd];

          ta.dataset.cordisxEditorFallback = 'true';
          const fallbackShikitorDisplay = getComputedStyle(shikitor).display;
          const fallbackCaretColor = getComputedStyle(ta).caretColor;
          delete ta.dataset.cordisxEditorFallback;

          return {
            violations: globalThis.__violations,
            renderMode: shikitor.dataset.shikitorRenderMode ?? '',
            nativeText: ta.dataset.cordisxEditorNativeText ?? '',
            textareaCaretColor: taStyle.caretColor,
            textareaColor: taStyle.color,
            cursorAfterVisibility: cursorAfter.visibility,
            cursorAfterBg: cursorAfter.backgroundColor,
            cursorWidth: Math.round(cursorRect.width * 10) / 10,
            cursorHeight: Math.round(cursorRect.height * 10) / 10,
            selectionBg: selectionStyle.backgroundColor,
            selectionRange,
            fallbackShikitorDisplay,
            fallbackCaretColor,
          };
        })()`)) as CaretProbeResult

        if (captureDir) {
          await cdp.evaluate(`(() => {
            globalThis.__editorHandle?.current?.focus({ preventScroll: true });
            globalThis.__editorHandle?.current?.setSelection(0, 5);
          })()`)
          await new Promise(resolve => setTimeout(resolve, 80))
          const shot = (await cdp.send('Page.captureScreenshot', { format: 'png' })) as { data: string }
          await writeFile(
            path.join(captureDir, `shikitor-selection-${theme}-2x.png`),
            Buffer.from(shot.data, 'base64'),
          )
        }

        expect(probe.violations).toEqual([])
        expect(probe.renderMode).toBe('less-dom')
        expect(probe.nativeText).toBe('true')
        expect(probe.textareaCaretColor).toBe('rgba(0, 0, 0, 0)')
        expect(probe.textareaColor).toBe(expectedTextColor[theme])
        expect(probe.cursorAfterVisibility).toBe('visible')
        expect(probe.cursorAfterBg).toBe(expectedTextColor[theme])
        expect(probe.cursorWidth).toBeGreaterThanOrEqual(1)
        expect(probe.cursorHeight).toBeGreaterThanOrEqual(12)
        expect(probe.selectionRange).toEqual([0, 5])
        expect(probe.selectionBg).not.toBe('rgba(0, 0, 0, 0)')
        expect(probe.fallbackShikitorDisplay).toBe('none')
        expect(probe.fallbackCaretColor).toBe(expectedTextColor[theme])
      }
    } finally {
      await cdp?.close()
      if (browser !== undefined) await stopChrome(browser)
      server.closeAllConnections()
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
      await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  },
  60_000,
)
