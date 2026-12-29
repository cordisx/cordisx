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
  width: 420px;
  box-sizing: border-box;
}
.composer-card {
  border: 1px solid var(--cx-border);
  border-radius: 14px;
  background: var(--cx-surface-raised);
  padding: 10px 12px;
}
`

interface ShortcutState {
  readonly val: string
  readonly sel: readonly [number, number, string]
  readonly cursorX: number
  readonly cursorY: number
  readonly containerWidth: number
  readonly renderMode: string
  readonly renderKind: string
  readonly bandCount: number
  readonly bandWidth: number
  readonly violations: number
}

it.skipIf(chrome === undefined)(
  'handles Cmd/Opt/Ctrl/Home/End cursor navigation, soft-wrap affinity, Shift selections, and atomic-safe deletions across less-dom and folded quote pills under strict CSP',
  async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'cordisx-caret-shortcuts-'))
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
              '9f8c7b6a-5432-4109-8765-43210fedcba9': '交给原开发对话更新技能和经验文',
              '1': '这是一段比原始短标记宽很多的引用预览标题',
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
              const editorRef = useRef(null);
              globalThis.__editorHandle = editorRef;
              globalThis.__setValue = next => setValue(next);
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
                    maxHeight: 160,
                    placeholder: '输入消息…',
                    'aria-label': 'Composer',
                    inlineReplacements: extractReplacements(value),
                  }),
                ),
              );
            }

            createRoot(document.getElementById('root')).render(React.createElement(Harness));
            globalThis.__mounted = true;
          `,
          resolveDir: process.cwd(),
          sourcefile: 'caret-shortcuts-fixture.tsx',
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
      // Emulate macOS platform so Cmd/Opt/Ctrl shortcuts execute identically on macOS and Linux CI.
      await cdp.send('Emulation.setUserAgentOverride', {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        platform: 'MacIntel',
      })
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` })

      await expect.poll(() => cdp!.evaluate('globalThis.__mounted === true'), { timeout: 15_000 }).toBe(true)
      await expect.poll(
        () =>
          cdp!.evaluate(`(() => {
            const shikitor = document.querySelector('.shikitor.shikitor--attached');
            return Boolean(shikitor && shikitor.dataset.shikitorRenderMode === 'less-dom');
          })()`),
        { timeout: 15_000 },
      ).toBe(true)

      const waitFrames = () =>
        cdp!.evaluate(
          'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 60))))',
        )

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

      const readState = () =>
        cdp!.evaluate<ShortcutState>(`(() => {
          const ta = document.querySelector('textarea[aria-label="Composer"]');
          const sh = document.querySelector('.shikitor.shikitor--attached');
          const c = sh.querySelector('.shikitor-container').getBoundingClientRect();
          const cur = sh.querySelector('.shikitor-cursor').getBoundingClientRect();
          const out = sh.querySelector('.shikitor-output');
          const bands = [...sh.querySelectorAll('.shikitor-inline-replacement-selection__line')];
          return {
            val: ta.value,
            sel: [ta.selectionStart, ta.selectionEnd, ta.selectionDirection],
            cursorX: Math.round((cur.left - c.left) * 10) / 10,
            cursorY: Math.round((cur.top - c.top) * 10) / 10,
            containerWidth: Math.round(c.width * 10) / 10,
            renderMode: sh.dataset.shikitorRenderMode || '',
            renderKind: out.dataset.renderKind || '',
            bandCount: bands.length,
            bandWidth: bands[0] ? Math.round(parseFloat(bands[0].style.width) * 10) / 10 : 0,
            violations: globalThis.__violations.length,
          };
        })()`)

      const dispatchKey = async (opts: {
        readonly key: string
        readonly code: string
        readonly vk: number
        readonly modifiers?: number
        readonly commands?: readonly string[]
        readonly skipKeyUp?: boolean
      }) => {
        await cdp!.send('Input.dispatchKeyEvent', {
          type: 'rawKeyDown',
          key: opts.key,
          code: opts.code,
          windowsVirtualKeyCode: opts.vk,
          modifiers: opts.modifiers ?? 0,
          ...(opts.commands !== undefined ? { commands: opts.commands } : {}),
        })
        if (opts.skipKeyUp !== true) {
          await cdp!.send('Input.dispatchKeyEvent', {
            type: 'keyUp',
            key: opts.key,
            code: opts.code,
            windowsVirtualKeyCode: opts.vk,
            modifiers: opts.modifiers ?? 0,
          })
        }
        await waitFrames()
      }

      // 1. less-dom soft-wrapped lines (continuous word + space-wrapped):
      // Cmd+Right on row 1 stays on row 1 right edge (upstream affinity); Cmd+Left on row 2 lands at row 2 left edge.
      const softWrapWord = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
      await cdp.evaluate(`globalThis.__setValue(${JSON.stringify(softWrapWord)})`)
      await waitFrames()
      await cdp.evaluate(`(() => {
        globalThis.__editorHandle.current.focus({ preventScroll: true });
        globalThis.__editorHandle.current.setSelection(0, 0);
      })()`)
      await waitFrames()
      // macOS Meta suppresses keyup for ArrowRight (skipKeyUp: true).
      await dispatchKey({
        key: 'ArrowRight',
        code: 'ArrowRight',
        vk: 39,
        modifiers: 4,
        commands: ['moveToRightEndOfLine'],
        skipKeyUp: true,
      })
      const row1End = await readState()
      expect(row1End.renderMode).toBe('less-dom')
      expect(row1End.sel[0]).toBeGreaterThan(20)
      expect(row1End.sel[0]).toBeLessThan(softWrapWord.length)
      expect(row1End.cursorY).toBeLessThan(8)
      expect(row1End.cursorX).toBeGreaterThan(row1End.containerWidth - 30)

      await dispatchKey({
        key: 'ArrowLeft',
        code: 'ArrowLeft',
        vk: 37,
        modifiers: 4,
        commands: ['moveToLeftEndOfLine'],
        skipKeyUp: true,
      })
      const row1Back = await readState()
      expect(row1Back.sel[0]).toBe(0)
      expect(row1Back.cursorX).toBeLessThanOrEqual(1)
      expect(row1Back.cursorY).toBeLessThan(8)

      // Cmd+Left from row 2 end lands on the exact same wrap offset with downstream affinity (row 2 col 0).
      await cdp.evaluate(
        `globalThis.__editorHandle.current.setSelection(${softWrapWord.length}, ${softWrapWord.length})`,
      )
      await waitFrames()
      await dispatchKey({
        key: 'ArrowLeft',
        code: 'ArrowLeft',
        vk: 37,
        modifiers: 4,
        commands: ['moveToLeftEndOfLine'],
        skipKeyUp: true,
      })
      const row2Start = await readState()
      expect(row2Start.sel[0]).toBe(row1End.sel[0])
      expect(row2Start.cursorX).toBeLessThanOrEqual(1)
      expect(row2Start.cursorY).toBeGreaterThan(15)

      // Shift+Cmd+Right from offset 0 selects row 1 and keeps caret at row 1 right edge.
      await cdp.evaluate('globalThis.__editorHandle.current.setSelection(0, 0)')
      await waitFrames()
      await dispatchKey({
        key: 'ArrowRight',
        code: 'ArrowRight',
        vk: 39,
        modifiers: 12,
        commands: ['moveToRightEndOfLineAndModifySelection'],
        skipKeyUp: true,
      })
      const shiftRow1 = await readState()
      expect(shiftRow1.sel[0]).toBe(0)
      expect(shiftRow1.sel[1]).toBe(row1End.sel[0])
      expect(shiftRow1.cursorY).toBeLessThan(8)
      expect(shiftRow1.cursorX).toBeGreaterThan(shiftRow1.containerWidth - 30)

      // 2. Single visual row with 1 folded quote pill (raw UUID wraps across 2 rows in hidden textarea):
      const qLong = '[[quote:9f8c7b6a-5432-4109-8765-43210fedcba9]]'
      const pillSingleRow = `前文 ${qLong} 后文`
      const pillStart = pillSingleRow.indexOf(qLong)
      const pillEnd = pillStart + qLong.length
      await cdp.evaluate(`globalThis.__setValue(${JSON.stringify(pillSingleRow)})`)
      await waitForPillCount(1)
      await waitFrames()

      await cdp.evaluate(`(() => {
        globalThis.__editorHandle.current.focus({ preventScroll: true });
        globalThis.__editorHandle.current.setSelection(0, 0);
      })()`)
      await waitFrames()
      await dispatchKey({
        key: 'ArrowRight',
        code: 'ArrowRight',
        vk: 39,
        modifiers: 4,
        commands: ['moveToRightEndOfLine'],
        skipKeyUp: true,
      })
      const pillLineEnd = await readState()
      expect(pillLineEnd.renderKind).toBe('html')
      expect(pillLineEnd.sel[0]).toBe(pillSingleRow.length)
      expect(pillLineEnd.cursorY).toBeLessThan(8)

      await dispatchKey({
        key: 'ArrowLeft',
        code: 'ArrowLeft',
        vk: 37,
        modifiers: 4,
        commands: ['moveToLeftEndOfLine'],
        skipKeyUp: true,
      })
      const pillLineStart = await readState()
      expect(pillLineStart.sel[0]).toBe(0)
      expect(pillLineStart.cursorX).toBeLessThanOrEqual(1)

      await dispatchKey({
        key: 'ArrowRight',
        code: 'ArrowRight',
        vk: 39,
        modifiers: 12,
        commands: ['moveToRightEndOfLineAndModifySelection'],
        skipKeyUp: true,
      })
      const pillShiftRight = await readState()
      expect([pillShiftRight.sel[0], pillShiftRight.sel[1]]).toEqual([0, pillSingleRow.length])
      expect(pillShiftRight.bandCount).toBe(1)
      expect(pillShiftRight.bandWidth).toBeGreaterThan(100)
      expect(Math.abs(pillShiftRight.bandWidth - pillLineEnd.cursorX)).toBeLessThanOrEqual(3)

      // Opt+Left after pill jumps cleanly to pill start (never trapped at pillEnd).
      await cdp.evaluate(`globalThis.__editorHandle.current.setSelection(${pillEnd}, ${pillEnd})`)
      await waitFrames()
      await dispatchKey({
        key: 'ArrowLeft',
        code: 'ArrowLeft',
        vk: 37,
        modifiers: 1,
        commands: ['moveWordBackward'],
      })
      expect((await readState()).sel[0]).toBe(pillStart)

      // Opt+Right before pill jumps cleanly to pill end.
      await dispatchKey({
        key: 'ArrowRight',
        code: 'ArrowRight',
        vk: 39,
        modifiers: 1,
        commands: ['moveWordForward'],
      })
      expect((await readState()).sel[0]).toBe(pillEnd)

      // 3. Wide short-token pill wrapping across multiple visual rows (diverges from hidden textarea rows):
      const widePillWrapped =
        'prefix [[q:1]] wrapping tail alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi'
      await cdp.evaluate(`globalThis.__setValue(${JSON.stringify(widePillWrapped)})`)
      await waitForPillCount(1)
      await waitFrames()
      await cdp.evaluate('globalThis.__editorHandle.current.setSelection(0, 0)')
      await waitFrames()
      await dispatchKey({
        key: 'ArrowRight',
        code: 'ArrowRight',
        vk: 39,
        modifiers: 4,
        commands: ['moveToRightEndOfLine'],
        skipKeyUp: true,
      })
      const wideRow1End = await readState()
      expect(wideRow1End.sel[0]).toBeGreaterThan(10)
      expect(wideRow1End.sel[0]).toBeLessThan(widePillWrapped.length)
      expect(wideRow1End.cursorY).toBeLessThan(8)
      expect(wideRow1End.cursorX).toBeGreaterThan(wideRow1End.containerWidth * 0.5)

      // Cmd+Left on last visual row stays on that row at col 0; ArrowUp moves cleanly up one visual row.
      await cdp.evaluate(
        `globalThis.__editorHandle.current.setSelection(${widePillWrapped.length}, ${widePillWrapped.length})`,
      )
      await waitFrames()
      const wideLastRowBefore = await readState()
      expect(wideLastRowBefore.cursorY).toBeGreaterThan(30)
      await dispatchKey({
        key: 'ArrowLeft',
        code: 'ArrowLeft',
        vk: 37,
        modifiers: 4,
        commands: ['moveToLeftEndOfLine'],
        skipKeyUp: true,
      })
      const wideLastRowStart = await readState()
      expect(wideLastRowStart.cursorX).toBeLessThanOrEqual(1)
      expect(Math.abs(wideLastRowStart.cursorY - wideLastRowBefore.cursorY)).toBeLessThanOrEqual(2)

      await cdp.evaluate(
        `globalThis.__editorHandle.current.setSelection(${widePillWrapped.length}, ${widePillWrapped.length})`,
      )
      await waitFrames()
      await dispatchKey({
        key: 'ArrowUp',
        code: 'ArrowUp',
        vk: 38,
        modifiers: 0,
        commands: ['moveUp'],
      })
      const wideAfterUp = await readState()
      expect(wideAfterUp.cursorY).toBeLessThan(wideLastRowBefore.cursorY - 15)
      expect(wideAfterUp.cursorY).toBeGreaterThan(10)

      // 4. Multi-line pill document: Cmd+Up/Down, Ctrl+A/E, and Cmd+Backspace never slice raw [[quote:...]] markup.
      const multiLinePill = `${pillSingleRow}\n第二行文本`
      await cdp.evaluate(`globalThis.__setValue(${JSON.stringify(multiLinePill)})`)
      await waitForPillCount(1)
      await waitFrames()
      await cdp.evaluate('globalThis.__editorHandle.current.setSelection(0, 0)')
      await waitFrames()
      await dispatchKey({
        key: 'ArrowDown',
        code: 'ArrowDown',
        vk: 40,
        modifiers: 4,
        commands: ['moveToEndOfDocument'],
        skipKeyUp: true,
      })
      expect((await readState()).sel[0]).toBe(multiLinePill.length)

      await dispatchKey({
        key: 'ArrowUp',
        code: 'ArrowUp',
        vk: 38,
        modifiers: 4,
        commands: ['moveToBeginningOfDocument'],
        skipKeyUp: true,
      })
      expect((await readState()).sel[0]).toBe(0)

      await dispatchKey({
        key: 'e',
        code: 'KeyE',
        vk: 69,
        modifiers: 2,
        commands: ['moveToEndOfParagraph'],
      })
      expect((await readState()).sel[0]).toBe(pillSingleRow.length)

      await dispatchKey({
        key: 'Backspace',
        code: 'Backspace',
        vk: 8,
        modifiers: 4,
        commands: ['deleteToBeginningOfLine'],
        skipKeyUp: true,
      })
      const afterCmdBackspace = await readState()
      expect(afterCmdBackspace.val).toBe('\n第二行文本')
      expect(afterCmdBackspace.sel[0]).toBe(0)
      expect(afterCmdBackspace.violations).toBe(0)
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
