import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Plugin } from 'esbuild'

const SHIKITOR_CORE_PATH = /(?:^|[\\/])@shikitor[\\/]core(?:[\\/]|$)/u
const SHIKI_BARREL_FILTER = /^shiki(?:\/langs|\/themes)?$/
const SLIM_SHIKI_NAMESPACE = 'cordisx-slim-shiki'
const RESOLVE_DIR = path.dirname(fileURLToPath(import.meta.url))

const SLIM_SHIKI_LANGS_MODULE = `const shell = () => import('shiki/langs/shellscript.mjs')
const javascript = () => import('shiki/langs/javascript.mjs')
const markdown = () => import('shiki/langs/markdown.mjs')
const typescript = () => import('shiki/langs/typescript.mjs')
const yaml = () => import('shiki/langs/yaml.mjs')

export const bundledLanguages = {
  bash: shell,
  css: () => import('shiki/langs/css.mjs'),
  html: () => import('shiki/langs/html.mjs'),
  javascript,
  js: javascript,
  json: () => import('shiki/langs/json.mjs'),
  jsx: () => import('shiki/langs/jsx.mjs'),
  markdown,
  md: markdown,
  sh: shell,
  shell,
  shellscript: shell,
  tsx: () => import('shiki/langs/tsx.mjs'),
  ts: typescript,
  typescript,
  yaml,
  yml: yaml,
  zsh: shell,
}
`

const SLIM_SHIKI_THEMES_MODULE = `export const bundledThemes = {
  'github-dark': () => import('shiki/themes/github-dark.mjs'),
  'github-light': () => import('shiki/themes/github-light.mjs'),
}
`

const SLIM_SHIKI_INFO_MODULE = `export const bundledThemesInfo = [
  { id: 'github-dark', displayName: 'GitHub Dark', type: 'dark' },
  { id: 'github-light', displayName: 'GitHub Light', type: 'light' },
]
`

/**
 * Scope `@shikitor/core`'s `shiki/langs`, `shiki/themes`, and `shiki` barrel
 * imports to the Host's supported language and theme set so esbuild does not
 * inline all 260 TextMate grammars (~8.1 MB) and 65 themes (~1.3 MB).
 */
export function createSlimShikiPlugin(): Plugin {
  return {
    name: SLIM_SHIKI_NAMESPACE,
    setup(build) {
      build.onResolve({ filter: SHIKI_BARREL_FILTER }, args => {
        if (!SHIKITOR_CORE_PATH.test(args.importer)) return undefined
        return { path: args.path, namespace: SLIM_SHIKI_NAMESPACE }
      })
      build.onLoad({ filter: /.*/, namespace: SLIM_SHIKI_NAMESPACE }, args => {
        if (args.path === 'shiki/langs') {
          return { contents: SLIM_SHIKI_LANGS_MODULE, loader: 'js', resolveDir: RESOLVE_DIR }
        }
        if (args.path === 'shiki/themes') {
          return { contents: SLIM_SHIKI_THEMES_MODULE, loader: 'js', resolveDir: RESOLVE_DIR }
        }
        if (args.path === 'shiki') {
          return { contents: SLIM_SHIKI_INFO_MODULE, loader: 'js', resolveDir: RESOLVE_DIR }
        }
        return undefined
      })
    },
  }
}
