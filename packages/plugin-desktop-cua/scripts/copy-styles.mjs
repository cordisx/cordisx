import { copyFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = path.join(packageRoot, 'src/ui/desktop-cua.css')
const targetDir = path.join(packageRoot, 'dist/ui')
mkdirSync(targetDir, { recursive: true })
copyFileSync(source, path.join(targetDir, 'desktop-cua.css'))
