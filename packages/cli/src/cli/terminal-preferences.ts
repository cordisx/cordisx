import path from 'node:path'
import {
  ensureCordisXHomeDirectory,
  type HomeConfigPathOptions,
  loadValidatedConfigDocument,
  materializeValidatedConfigDocument,
  resolveHomeConfigPath,
  updateConfigDocumentAtomic,
} from '../config/home-config.js'
import { isTerminalClient, type TerminalClient } from './terminal-parse.js'

interface TerminalPreferences {
  readonly version: 1
  readonly runtime: TerminalClient
}

function parseTerminalPreferences(value: unknown): TerminalPreferences {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('expected an object')
  const row = value as Record<string, unknown>
  if (Object.keys(row).some(key => key !== 'version' && key !== 'runtime')) throw new Error('unknown field')
  if (row.version !== 1 || !isTerminalClient(row.runtime)) throw new Error('invalid version or runtime')
  return { version: 1, runtime: row.runtime }
}

function preferencesPath(options: HomeConfigPathOptions): string {
  return path.join(path.dirname(resolveHomeConfigPath(options)), 'cli-runtime.json')
}

/** This file is separate from Host and Channel state, so older Hosts can still read their configuration. */
export async function readTerminalDefault(options: HomeConfigPathOptions): Promise<TerminalClient> {
  try {
    return (await loadValidatedConfigDocument(
      preferencesPath(options),
      'CLI runtime preference',
      parseTerminalPreferences,
    ))
      .runtime
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'codex'
    throw error
  }
}

export async function writeTerminalDefault(runtime: TerminalClient, options: HomeConfigPathOptions): Promise<void> {
  await ensureCordisXHomeDirectory(options)
  const file = preferencesPath(options)
  const validate = (value: unknown) => {
    parseTerminalPreferences(value)
  }
  await materializeValidatedConfigDocument(
    file,
    'CLI runtime preference',
    { version: 1, runtime: 'codex' },
    parseTerminalPreferences,
  )
  await updateConfigDocumentAtomic(file, 'CLI runtime preference', validate, current => ({ ...current, runtime }))
}
