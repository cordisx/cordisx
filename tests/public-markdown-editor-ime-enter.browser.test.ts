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
html, body {
  margin: 0;
  padding: 0;
  background: #17191d;
  color: #eef0f3;
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
  font-size: 14px;
  line-height: 1.5;
}
.stage { padding: 24px; width: 480px; box-sizing: border-box; }
`

it.skipIf(chrome === undefined)(
  'prevents IME Enter confirmation from submitting existing text in Shikitor PublicMarkdownEditor & MessageComposer across all macOS IME event orderings',
  async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'cordisx-ime-enter-'))
    const server = createServer()
    let browser: ChildProcess | undefined
    let cdp: CdpClient | undefined
    try {
      const composerPath = path.resolve('packages/cli/src/renderer/host-ui/MessageComposer.tsx')
      const editorPath = path.resolve('packages/cli/src/renderer/host-ui/PublicMarkdownEditor.tsx')
      const shortcutsPath = path.resolve('packages/cli/src/shortcuts.ts')
      const bundle = await build({
        stdin: {
          contents: `
            import React, { useRef, useState } from 'react';
            import { createRoot } from 'react-dom/client';
            import { MessageComposer } from ${JSON.stringify(composerPath)};
            import { PublicMarkdownEditor } from ${JSON.stringify(editorPath)};
            import { matchesShortcutEvent } from ${JSON.stringify(shortcutsPath)};

            globalThis.__violations = [];
            document.addEventListener('securitypolicyviolation', event => {
              globalThis.__violations.push(event.violatedDirective);
            });

            function Harness() {
              const [composerVal, setComposerVal] = useState('已有内容');
              const [editorVal, setEditorVal] = useState('已有前缀');
              const composerSubmitted = useRef([]);
              const editorSubmitted = useRef([]);
              globalThis.__composerSubmitted = composerSubmitted.current;
              globalThis.__editorSubmitted = editorSubmitted.current;
              globalThis.__setComposerVal = next => setComposerVal(next);
              globalThis.__setEditorVal = next => setEditorVal(next);

              return React.createElement(
                'div',
                { className: 'stage' },
                React.createElement(MessageComposer, {
                  value: composerVal,
                  onValueChange: setComposerVal,
                  'aria-label': 'HostMessageComposer',
                  onSubmit: () => {
                    composerSubmitted.current.push(composerVal);
                    setComposerVal('');
                  },
                }),
                React.createElement(PublicMarkdownEditor, {
                  value: editorVal,
                  onValueChange: setEditorVal,
                  'aria-label': 'HostMarkdownEditor',
                  onKeyDown: event => {
                    if (matchesShortcutEvent(event, 'Enter | Mod+Enter', 'mac')) {
                      event.preventDefault();
                      if (editorVal.trim()) {
                        editorSubmitted.current.push(editorVal);
                        setEditorVal('');
                      }
                    }
                  },
                }),
              );
            }

            createRoot(document.getElementById('root')).render(React.createElement(Harness));
            globalThis.__mounted = true;
          `,
          resolveDir: process.cwd(),
          sourcefile: 'ime-enter-fixture.tsx',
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
            '<!doctype html><html data-theme="dark"><head><meta charset="utf-8"><link rel="stylesheet" href="/fixture.css"></head><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>',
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
            const editors = document.querySelectorAll('.shikitor.shikitor--attached');
            return editors.length === 2;
          })()`),
        { timeout: 15_000 },
      ).toBe(true)

      const waitFrames = () =>
        cdp!.evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 30))))')

      // Run all IME edge cases against BOTH MessageComposer and PublicMarkdownEditor+matchesShortcutEvent.
      for (
        const [label, submittedVar] of [
          ['HostMessageComposer', '__composerSubmitted'],
          ['HostMarkdownEditor', '__editorSubmitted'],
        ] as const
      ) {
        const result = await cdp.evaluate<{
          readonly prevented229: boolean
          readonly preventedProcess: boolean
          readonly preventedIsComposing: boolean
          readonly preventedActiveComp: boolean
          readonly preventedMacPostCompEnd: boolean
          readonly valueAfterImeCommits: string
          readonly submitsBeforeRealEnter: readonly string[]
          readonly submitsAfterRealEnter: readonly string[]
          readonly valueAfterRealEnter: string
        }>(`(async () => {
          const ta = document.querySelector('textarea[aria-label=${JSON.stringify(label)}]');
          ta.focus();
          ta.setSelectionRange(ta.value.length, ta.value.length);
          const initial = ta.value;
          const nativeSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
          const commitText = text => {
            nativeSetter.call(ta, ta.value + text);
            ta.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertCompositionText', data: text }));
          };

          // 1. isComposing: true
          const evIsComp = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true, bubbles: true, cancelable: true });
          ta.dispatchEvent(evIsComp);

          // 2. keyCode: 229
          const ev229 = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true });
          Object.defineProperty(ev229, 'keyCode', { value: 229 });
          ta.dispatchEvent(ev229);

          // 3. key: 'Process'
          const evProcess = new KeyboardEvent('keydown', { key: 'Process', code: 'Enter', bubbles: true, cancelable: true });
          ta.dispatchEvent(evProcess);

          // 4. Active composition with isComposing: false, keyCode: 13 -> commit
          ta.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
          const evActiveComp = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: false, bubbles: true, cancelable: true });
          ta.dispatchEvent(evActiveComp);
          ta.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }));
          commitText('你好');
          await new Promise(r => setTimeout(r, 20));

          // 5. macOS WebKit/Chromium: compositionstart -> compositionupdate -> compositionend -> immediate keydown(Enter, isComposing: false)
          ta.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
          ta.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: 'shijie' }));
          ta.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '世界' }));
          const evMacPost = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: false, bubbles: true, cancelable: true });
          ta.dispatchEvent(evMacPost);
          commitText('世界');
          await new Promise(r => setTimeout(r, 20));

          const submitsBeforeRealEnter = [...globalThis[${JSON.stringify(submittedVar)}]];
          const valueAfterImeCommits = ta.value;

          // 6. Real Enter immediately after confirming Enter was consumed submits full combined text.
          const evRealEnter = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: false, bubbles: true, cancelable: true });
          ta.dispatchEvent(evRealEnter);
          await new Promise(r => setTimeout(r, 20));

          return {
            prevented229: ev229.defaultPrevented,
            preventedProcess: evProcess.defaultPrevented,
            preventedIsComposing: evIsComp.defaultPrevented,
            preventedActiveComp: evActiveComp.defaultPrevented,
            preventedMacPostCompEnd: evMacPost.defaultPrevented,
            valueAfterImeCommits,
            submitsBeforeRealEnter,
            submitsAfterRealEnter: [...globalThis[${JSON.stringify(submittedVar)}]],
            valueAfterRealEnter: ta.value,
          };
        })()`)

        expect(result.preventedIsComposing).toBe(false)
        expect(result.prevented229).toBe(false)
        expect(result.preventedProcess).toBe(false)
        expect(result.preventedActiveComp).toBe(false)
        expect(result.preventedMacPostCompEnd).toBe(false)
        expect(result.submitsBeforeRealEnter).toEqual([])
        expect(result.valueAfterImeCommits).toBe(
          label === 'HostMessageComposer' ? '已有内容你好世界' : '已有前缀你好世界',
        )
        expect(result.submitsAfterRealEnter).toEqual([
          label === 'HostMessageComposer' ? '已有内容你好世界' : '已有前缀你好世界',
        ])
        expect(result.valueAfterRealEnter).toBe('')
      }

      // 7. Real CDP Input.imeSetComposition + rawKeyDown(Enter) while composing + Input.insertText on MessageComposer.
      await cdp.evaluate(`(() => {
        globalThis.__setComposerVal('CDP前缀');
        globalThis.__composerSubmitted.length = 0;
      })()`)
      await waitFrames()
      await cdp.evaluate(`(() => {
        const ta = document.querySelector('textarea[aria-label="HostMessageComposer"]');
        ta.focus();
        ta.setSelectionRange(ta.value.length, ta.value.length);
      })()`)
      await cdp.send('Input.imeSetComposition', { text: 'nihao', selectionStart: 5, selectionEnd: 5 })
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
      })
      await cdp.send('Input.insertText', { text: '测试' })
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
      })
      await waitFrames()

      const cdpState = await cdp.evaluate<{
        readonly val: string
        readonly submitted: readonly string[]
        readonly violations: number
      }>(`(() => ({
        val: document.querySelector('textarea[aria-label="HostMessageComposer"]').value,
        submitted: [...globalThis.__composerSubmitted],
        violations: globalThis.__violations.length,
      }))()`)
      expect(cdpState.submitted).toEqual([])
      expect(cdpState.val).toBe('CDP前缀测试')
      expect(cdpState.violations).toBe(0)

      // Pressing Enter now submits the full combined text cleanly.
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
      })
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
      })
      await waitFrames()
      const cdpAfterEnter = await cdp.evaluate<readonly string[]>('globalThis.__composerSubmitted')
      expect(cdpAfterEnter).toEqual(['CDP前缀测试'])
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
