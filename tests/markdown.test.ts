import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'
import { createSlimShikiPlugin } from '../packages/cli/src/launcher/slim-shiki-esbuild-plugin.js'
import { highlightSafeMarkdownCodeBlocks, renderSafeMarkdown } from '../packages/cli/src/renderer/markdown.js'

describe('safe manager Markdown renderer', () => {
  it('renders README structure without interpreting raw HTML', () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>')
    const article = renderSafeMarkdown(
      dom.window.document,
      [
        '# Demo',
        '',
        'A **trusted** plugin with `slots` and [docs](https://cordisx.github.io/).',
        '',
        '- first',
        '- <img src=x onerror=alert(1)>',
        '- [x] shipped',
        '',
        '1. first step',
        '2. second step',
        '',
        '> A **safe** quote.',
        '',
        '| Name | State | Count |',
        '| --- | :---: | ---: |',
        '| Demo | Ready | 12 |',
        '',
        '---',
        '',
        '```html',
        '<script>alert(1)</script>',
        '```',
      ].join('\n'),
    )

    expect(article.querySelector('h1')?.textContent).toBe('Demo')
    expect(article.querySelector('strong')?.textContent).toBe('trusted')
    expect(article.querySelector('p code')?.textContent).toBe('slots')
    expect(article.querySelector('a')?.getAttribute('href')).toBe('https://cordisx.github.io/')
    expect(article.querySelectorAll('li')).toHaveLength(5)
    expect(article.querySelector('ol')?.textContent).toContain('second step')
    expect(article.querySelector('.task-list-item input')?.hasAttribute('disabled')).toBe(true)
    expect(article.querySelector('blockquote strong')?.textContent).toBe('safe')
    const tableWrap = article.querySelector('.cxr-markdown-table-wrap')
    expect(tableWrap).not.toBeNull()
    const ths = [...(tableWrap?.querySelectorAll('table th') ?? [])]
    expect(ths).toHaveLength(3)
    expect(ths[1]?.getAttribute('align')).toBe('center')
    expect(ths[2]?.getAttribute('align')).toBe('right')
    const tds = [...(tableWrap?.querySelectorAll('table td') ?? [])]
    expect(tds[0]?.textContent).toBe('Demo')
    expect(tds[1]?.getAttribute('align')).toBe('center')
    expect(tds[2]?.getAttribute('align')).toBe('right')
    expect(article.querySelector('hr')).not.toBeNull()
    expect(article.querySelector('pre code')?.textContent).toBe('<script>alert(1)</script>')
    expect(article.querySelector('pre code')?.dataset.language).toBe('html')
    expect(article.querySelector('script')).toBeNull()
    expect(article.querySelector('img')).toBeNull()
    expect(article.textContent).toContain('<img src=x onerror=alert(1)>')
    dom.window.close()
  })

  it('projects fenced code through Shiki token spans without inserting source HTML', async () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>')
    const article = renderSafeMarkdown(dom.window.document, '```ts\nconst answer = 42\n```')
    dom.window.document.body.append(article)
    await highlightSafeMarkdownCodeBlocks(article, 'dark')
    const code = article.querySelector<HTMLElement>('pre > code')!
    expect(code.dataset.shikiTheme).toBe('dark')
    expect(code.querySelectorAll('.cxm-readme-code-line span').length).toBeGreaterThan(0)
    expect(code.textContent).toBe('const answer = 42')
    expect(code.querySelector('script')).toBeNull()
    dom.window.close()
  })

  it('does not project the closing-fence newline as an empty code row', async () => {
    const dom = new JSDOM(
      '<!doctype html><html><body><article><pre><code data-language="bash">npm run dev\n</code></pre></article></body></html>',
    )
    const article = dom.window.document.querySelector<HTMLElement>('article')!
    await highlightSafeMarkdownCodeBlocks(article, 'dark')
    expect(article.querySelectorAll('.cxm-readme-code-line')).toHaveLength(1)
    expect(article.querySelector('code')?.textContent).toBe('npm run dev')
    dom.window.close()
  })

  it('highlights all supported languages and aliases in dark and light themes and falls back safely', async () => {
    const samples: ReadonlyArray<readonly [string, string, boolean]> = [
      ['bash', 'echo "hello $USER" && npm run dev', true],
      ['sh', 'export PORT=8080', true],
      ['shell', 'echo ok', true],
      ['zsh', 'setopt extendedglob', true],
      ['shellscript', '#!/usr/bin/env bash\nset -euo pipefail', true],
      ['css', '.card:hover { color: #366ef4; }', true],
      ['html', '<div class="box"><a href="https://cordisx.github.io">docs</a></div>', true],
      ['javascript', 'export const sum = (a, b) => a + b', true],
      ['js', 'const value = 42', true],
      ['json', '{"enabled": true, "count": 3}', true],
      ['jsx', 'export const Badge = () => <span className="tag">{42}</span>', true],
      ['markdown', '# Heading\n\n- **bold** and `inline`', true],
      ['tsx', 'export const Item = ({ id }: { id: string }) => <div>{id}</div>', true],
      ['typescript', 'interface Config { readonly port: number }\nconst cfg: Config = { port: 3000 }', true],
      ['ts', 'type Status = "ready" | "idle"', true],
      ['yaml', 'name: cordisx\nenabled: true', true],
      ['yml', 'version: 2\nitems:\n  - one', true],
      ['text', 'plain text block', false],
      ['python', 'def greet(name):\n    return f"hi {name}"', false],
      ['rust', 'fn main() { println!("hi"); }', false],
    ]

    for (const [language, source, expectColoredTokens] of samples) {
      const colorsByTheme = new Map<'dark' | 'light', string[]>()
      for (const theme of ['dark', 'light'] as const) {
        const dom = new JSDOM('<!doctype html><html><body></body></html>')
        const article = renderSafeMarkdown(dom.window.document, `\`\`\`${language}\n${source}\n\`\`\``)
        dom.window.document.body.append(article)
        await highlightSafeMarkdownCodeBlocks(article, theme)
        const code = article.querySelector<HTMLElement>('pre > code')!
        expect(code.dataset.shikiTheme).toBe(theme)
        expect(code.textContent).toBe(source)
        const colors = [...code.querySelectorAll<HTMLElement>('.cxm-readme-code-line span')]
          .map(span => span.style.color)
          .filter(Boolean)
        if (expectColoredTokens) {
          expect(colors.length, `${language} (${theme})`).toBeGreaterThan(0)
        } else {
          expect(colors.length, `${language} (${theme})`).toBe(0)
        }
        colorsByTheme.set(theme, colors)
        dom.window.close()
      }
      if (expectColoredTokens) {
        expect(colorsByTheme.get('dark'), `${language} dark vs light palette`).not.toEqual(colorsByTheme.get('light'))
      }
    }
  })

  it('bundles only the supported Shiki grammars, themes, and JS engine (no Oniguruma WASM)', async () => {
    const cliRoot = path.dirname(fileURLToPath(new URL('../packages/cli/package.json', import.meta.url)))
    const bundled = await build({
      stdin: {
        contents: `export { highlightSafeMarkdownCodeBlocks } from './src/renderer/markdown.ts';
export { prepareShikitorSyntax } from '@shikitor/core';`,
        resolveDir: cliRoot,
        loader: 'ts',
      },
      absWorkingDir: cliRoot,
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: ['chrome120'],
      minifyWhitespace: true,
      minifySyntax: true,
      plugins: [createSlimShikiPlugin()],
      write: false,
      metafile: true,
    })
    const outputMeta = Object.values(bundled.metafile.outputs)[0]!
    const shikiInputs = Object.entries(outputMeta.inputs).filter(
      ([file, info]) => info.bytesInOutput > 0 && (file.includes('node_modules/shiki/') || file.includes('@shikijs/')),
    )
    const shikiBytes = shikiInputs.reduce((total, [, info]) => total + info.bytesInOutput, 0)
    expect(shikiInputs.some(([file]) => file.includes('engine-oniguruma'))).toBe(false)
    expect(shikiInputs.some(([file]) => file.includes('wasm-inlined'))).toBe(false)
    expect(shikiInputs.some(([file]) => file.includes('@shikijs/langs/dist/cpp.mjs'))).toBe(false)
    expect(shikiInputs.some(([file]) => file.includes('@shikijs/themes/dist/dracula.mjs'))).toBe(false)
    expect(shikiBytes).toBeLessThan(1_500_000)

    const mod = await import(
      `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0]!.contents).toString('base64')}`
    )
    await expect(mod.prepareShikitorSyntax({ language: 'markdown', theme: 'github-dark' })).resolves.toBeUndefined()
  }, 30_000)
})
