import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { searchWorkspaceEntries } from '../packages/cli/src/launcher/workspace-entries.js'

const tempDirs: string[] = []

async function makeWorkspace(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cx-ws-search-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('workspace file & folder search', () => {
  it('matches both files and directories, skips ignored directories, and ranks exact/basename/shallow matches first', async () => {
    const root = await makeWorkspace()
    await mkdir(path.join(root, 'src', 'components'), { recursive: true })
    await mkdir(path.join(root, 'packages', 'cli', 'src'), { recursive: true })
    await mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true })
    await mkdir(path.join(root, '.git', 'objects'), { recursive: true })
    await mkdir(path.join(root, 'dist'), { recursive: true })
    await mkdir(path.join(root, '.next'), { recursive: true })

    await writeFile(path.join(root, 'README.md'), '# root readme\n')
    await writeFile(path.join(root, 'src', 'trace-panel.tsx'), 'export const TracePanel = () => null\n')
    await writeFile(path.join(root, 'src', 'components', 'trace-item.tsx'), 'export const TraceItem = () => null\n')
    await writeFile(path.join(root, 'packages', 'cli', 'src', 'trace.ts'), 'export const trace = 1\n')
    await writeFile(path.join(root, 'node_modules', 'pkg', 'trace.ts'), 'ignored')
    await writeFile(path.join(root, '.git', 'objects', 'trace'), 'ignored')
    await writeFile(path.join(root, 'dist', 'trace.js'), 'ignored')
    await writeFile(path.join(root, '.next', 'trace.json'), 'ignored')
    await writeFile(path.join(root, '.DS_Store'), 'ignored')

    // Substring match returning files while excluding ignored dirs
    const traceResult = await searchWorkspaceEntries({ cwd: root, query: 'trace', limit: 20 })
    expect(traceResult.ok).toBe(true)
    if (!traceResult.ok) return
    const rels = traceResult.entries.map(e => e.relativePath)
    expect(rels).toContain('src/trace-panel.tsx')
    expect(rels).toContain('src/components/trace-item.tsx')
    expect(rels).toContain('packages/cli/src/trace.ts')
    expect(
      rels.some(r => r.includes('node_modules') || r.includes('.git') || r.includes('dist') || r.includes('.next')),
    )
      .toBe(false)
    // Every file entry includes byte size
    const panel = traceResult.entries.find(e => e.relativePath === 'src/trace-panel.tsx')
    expect(panel?.kind).toBe('file')
    expect(panel?.size).toBeGreaterThan(0)

    // Matches directories as well as files
    const dirResult = await searchWorkspaceEntries({ cwd: root, query: 'components', limit: 10 })
    expect(dirResult.ok).toBe(true)
    if (!dirResult.ok) return
    expect(dirResult.entries[0]).toMatchObject({
      relativePath: 'src/components',
      name: 'components',
      kind: 'directory',
    })
    expect(dirResult.entries[0]?.size).toBeUndefined()

    // Exact match ranks above deeper / substring matches
    const exactResult = await searchWorkspaceEntries({ cwd: root, query: 'trace.ts', limit: 10 })
    expect(exactResult.ok).toBe(true)
    if (!exactResult.ok) return
    expect(exactResult.entries[0]?.relativePath).toBe('packages/cli/src/trace.ts')

    // Fuzzy subsequence match on path
    const fuzzyResult = await searchWorkspaceEntries({ cwd: root, query: 'p/c/s/tr', limit: 10 })
    expect(fuzzyResult.ok).toBe(true)
    if (!fuzzyResult.ok) return
    expect(fuzzyResult.entries.some(e => e.relativePath === 'packages/cli/src/trace.ts')).toBe(true)

    // Empty query returns shallow top-level files and folders without .DS_Store or ignored dirs
    const emptyResult = await searchWorkspaceEntries({ cwd: root, query: '', limit: 20 })
    expect(emptyResult.ok).toBe(true)
    if (!emptyResult.ok) return
    const topNames = emptyResult.entries.map(e => e.relativePath)
    expect(topNames).toContain('README.md')
    expect(topNames).toContain('src')
    expect(topNames).toContain('packages')
    expect(topNames).not.toContain('.DS_Store')
    expect(topNames).not.toContain('node_modules')
  })

  it('rejects invalid, relative, traversal, non-existent, or file cwd', async () => {
    const root = await makeWorkspace()
    const filePath = path.join(root, 'plain.txt')
    await writeFile(filePath, 'hello')

    expect((await searchWorkspaceEntries({ cwd: '' })).ok).toBe(false)
    expect((await searchWorkspaceEntries({ cwd: 'relative/dir' })).ok).toBe(false)
    expect((await searchWorkspaceEntries({ cwd: path.join(root, '..', 'escape') })).ok).toBe(false)
    expect((await searchWorkspaceEntries({ cwd: path.join(root, 'does-not-exist') })).ok).toBe(false)
    expect((await searchWorkspaceEntries({ cwd: filePath })).ok).toBe(false)
    expect((await searchWorkspaceEntries({ cwd: `${root}\u0000` })).ok).toBe(false)
    expect((await searchWorkspaceEntries({ cwd: root, limit: 0 })).ok).toBe(false)
    expect((await searchWorkspaceEntries({ cwd: root, limit: 999 })).ok).toBe(false)
  })

  it('completes quickly on a multi-hundred-file tree with heavy ignored directories', async () => {
    const root = await makeWorkspace()
    await mkdir(path.join(root, 'node_modules', 'heavy'), { recursive: true })
    await Promise.all(
      Array.from(
        { length: 120 },
        (_, i) => writeFile(path.join(root, 'node_modules', 'heavy', `dep-${i}.js`), 'module.exports = {}'),
      ),
    )
    for (let pkg = 0; pkg < 8; pkg += 1) {
      const dir = path.join(root, 'packages', `pkg-${pkg}`, 'src')
      await mkdir(dir, { recursive: true })
      await Promise.all(
        Array.from({ length: 25 }, (_, i) => writeFile(path.join(dir, `module-${i}.ts`), `export const n = ${i}\n`)),
      )
    }

    const start = performance.now()
    const res = await searchWorkspaceEntries({ cwd: root, query: 'pkg-5/src/module-12', limit: 20 })
    const elapsedMs = performance.now() - start

    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.entries[0]?.relativePath).toBe('packages/pkg-5/src/module-12.ts')
    expect(elapsedMs).toBeLessThan(200)
  })
})
