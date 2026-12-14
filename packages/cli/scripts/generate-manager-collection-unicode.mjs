import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const unicodeVersion = '17.0.0'
const base = `https://www.unicode.org/Public/${unicodeVersion}/ucd`
const sources = {
  derived: `${base}/DerivedNormalizationProps.txt`,
  unicodeData: `${base}/UnicodeData.txt`,
}

async function read(url) {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`Unable to download ${url}: ${response.status}`)
  return await response.text()
}

function codePoint(value) {
  return Number.parseInt(value, 16)
}

function encodeUnicodeTables(nfkc, combining, decomposition, composition) {
  const nfkcTokens = []
  let prevCp = 0
  let i = 0
  while (i < nfkc.length) {
    const [cp, val] = nfkc[i]
    if (val.includes('\n') || val.includes('\r')) throw new Error(`Unexpected newline in NFKC mapping for ${cp}`)
    let rep = 1
    while (i + rep < nfkc.length && nfkc[i + rep][0] === cp + rep && nfkc[i + rep][1] === val) rep++
    let aff = 1
    const valCps = [...val].map(c => c.codePointAt(0))
    if (valCps.length === 1) {
      const baseTarget = valCps[0]
      while (i + aff < nfkc.length && nfkc[i + aff][0] === cp + aff) {
        const nextCps = [...nfkc[i + aff][1]].map(c => c.codePointAt(0))
        if (nextCps.length !== 1 || nextCps[0] !== baseTarget + aff) break
        aff++
      }
    }
    const delta = (cp - prevCp).toString(36)
    if (rep >= 3 && rep >= aff) {
      nfkcTokens.push(`${delta}*${rep.toString(36)}:${val}`)
      prevCp = cp + rep - 1
      i += rep
    } else if (aff >= 3) {
      nfkcTokens.push(`${delta}+${aff.toString(36)}:${val}`)
      prevCp = cp + aff - 1
      i += aff
    } else {
      nfkcTokens.push(`${delta}:${val}`)
      prevCp = cp
      i += 1
    }
  }

  const cccTokens = []
  prevCp = 0
  i = 0
  while (i < combining.length) {
    const [cp, ccc] = combining[i]
    let rep = 1
    while (i + rep < combining.length && combining[i + rep][0] === cp + rep && combining[i + rep][1] === ccc) rep++
    const delta = (cp - prevCp).toString(36)
    if (rep >= 2) {
      cccTokens.push(`${delta}*${rep.toString(36)}:${ccc.toString(36)}`)
      prevCp = cp + rep - 1
      i += rep
    } else {
      cccTokens.push(`${delta}:${ccc.toString(36)}`)
      prevCp = cp
      i += 1
    }
  }

  const decompTokens = []
  prevCp = 0
  for (const [cp, seq] of decomposition) {
    const delta = (cp - prevCp).toString(36)
    decompTokens.push(`${delta}:${seq.map(x => x.toString(36)).join('.')}`)
    prevCp = cp
  }

  const compSet = new Set(composition.map(([left, right, composed]) => `${left}:${right}=${composed}`))
  const excludedComposed = []
  for (const [cp, seq] of decomposition) {
    if (seq.length === 2 && !compSet.has(`${seq[0]}:${seq[1]}=${cp}`)) {
      excludedComposed.push(cp)
    }
  }
  excludedComposed.sort((a, b) => a - b)
  let prevEx = 0
  const exclTokens = excludedComposed.map(cp => {
    const d = (cp - prevEx).toString(36)
    prevEx = cp
    return d
  })

  return {
    nfkcPacked: nfkcTokens.join('\n'),
    cccPacked: cccTokens.join(','),
    decompPacked: decompTokens.join(','),
    exclPacked: exclTokens.join(','),
  }
}

const [derived, unicodeData] = await Promise.all([read(sources.derived), read(sources.unicodeData)])
const nfkc = []
const exclusions = new Set()
for (const raw of derived.split(/\r?\n/u)) {
  const line = raw.replace(/#.*/u, '').trim()
  if (line === '') continue
  const [rangeText, property, mappingText = ''] = line.split(';').map(value => value.trim())
  if (property === 'Full_Composition_Exclusion') {
    const [startText, endText = startText] = rangeText.split('..')
    for (let value = codePoint(startText); value <= codePoint(endText); value += 1) exclusions.add(value)
    continue
  }
  if (property !== 'NFKC_CF') continue
  const [startText, endText = startText] = rangeText.split('..')
  const mapping = mappingText === ''
    ? ''
    : mappingText.split(/\s+/u).map(value => String.fromCodePoint(codePoint(value))).join('')
  for (let value = codePoint(startText); value <= codePoint(endText); value += 1) nfkc.push([value, mapping])
}

const combining = []
const decomposition = []
for (const line of unicodeData.split(/\r?\n/u)) {
  if (line === '') continue
  const fields = line.split(';')
  const value = codePoint(fields[0])
  const ccc = Number.parseInt(fields[3], 10)
  if (ccc !== 0) combining.push([value, ccc])
  const rawDecomposition = fields[5]
  if (rawDecomposition === '' || rawDecomposition.startsWith('<')) continue
  decomposition.push([value, rawDecomposition.split(/\s+/u).map(codePoint)])
}

const composition = []
for (const [composed, mapping] of decomposition) {
  if (mapping.length !== 2 || exclusions.has(composed)) continue
  composition.push([mapping[0], mapping[1], composed])
}

const hashes = Object.fromEntries([
  ['DerivedNormalizationProps.txt', derived],
  ['UnicodeData.txt', unicodeData],
].map(([name, value]) => [name, createHash('sha256').update(value).digest('hex')]))

const packed = encodeUnicodeTables(nfkc, combining, decomposition, composition)

const source = `// Generated by packages/cli/scripts/generate-manager-collection-unicode.mjs.
// Unicode ${unicodeVersion}; do not hand-edit.
// DerivedNormalizationProps.txt sha256 ${hashes['DerivedNormalizationProps.txt']}
// UnicodeData.txt sha256 ${hashes['UnicodeData.txt']}

export const UNICODE_MANAGER_COLLECTION_VERSION = '${unicodeVersion}' as const

const NFKC_PACKED = ${JSON.stringify(packed.nfkcPacked)}
const CCC_PACKED = ${JSON.stringify(packed.cccPacked)}
const DECOMP_PACKED = ${JSON.stringify(packed.decompPacked)}
const COMP_EXCL_PACKED = ${JSON.stringify(packed.exclPacked)}

export interface ManagerCollectionUnicodeTables {
  readonly nfkcCasefoldMappings: ReadonlyMap<number, string>
  readonly canonicalCombiningClasses: ReadonlyMap<number, number>
  readonly canonicalDecompositions: ReadonlyMap<number, readonly number[]>
  readonly canonicalCompositions: ReadonlyMap<string, number>
}

let cachedTables: ManagerCollectionUnicodeTables | undefined

export function getManagerCollectionUnicodeTables(): ManagerCollectionUnicodeTables {
  if (cachedTables !== undefined) return cachedTables
  const nfkc = new Map<number, string>()
  let cp = 0
  for (const entry of NFKC_PACKED.split('\\n')) {
    const colon = entry.indexOf(':')
    const head = entry.slice(0, colon)
    const val = entry.slice(colon + 1)
    const star = head.indexOf('*')
    const plus = head.indexOf('+')
    if (star !== -1) {
      cp += Number.parseInt(head.slice(0, star), 36)
      const count = Number.parseInt(head.slice(star + 1), 36)
      for (let k = 0; k < count; k += 1) nfkc.set(cp + k, val)
      cp += count - 1
    } else if (plus !== -1) {
      cp += Number.parseInt(head.slice(0, plus), 36)
      const count = Number.parseInt(head.slice(plus + 1), 36)
      const base = val.codePointAt(0)!
      for (let k = 0; k < count; k += 1) nfkc.set(cp + k, String.fromCodePoint(base + k))
      cp += count - 1
    } else {
      cp += Number.parseInt(head, 36)
      nfkc.set(cp, val)
    }
  }

  const ccc = new Map<number, number>()
  cp = 0
  for (const entry of CCC_PACKED.split(',')) {
    const colon = entry.indexOf(':')
    const head = entry.slice(0, colon)
    const cls = Number.parseInt(entry.slice(colon + 1), 36)
    const star = head.indexOf('*')
    if (star !== -1) {
      cp += Number.parseInt(head.slice(0, star), 36)
      const count = Number.parseInt(head.slice(star + 1), 36)
      for (let k = 0; k < count; k += 1) ccc.set(cp + k, cls)
      cp += count - 1
    } else {
      cp += Number.parseInt(head, 36)
      ccc.set(cp, cls)
    }
  }

  const excluded = new Set<number>()
  cp = 0
  for (const token of COMP_EXCL_PACKED.split(',')) {
    if (token === '') continue
    cp += Number.parseInt(token, 36)
    excluded.add(cp)
  }

  const decomp = new Map<number, readonly number[]>()
  const comp = new Map<string, number>()
  cp = 0
  for (const entry of DECOMP_PACKED.split(',')) {
    const colon = entry.indexOf(':')
    cp += Number.parseInt(entry.slice(0, colon), 36)
    const seq = entry.slice(colon + 1).split('.').map(part => Number.parseInt(part, 36))
    decomp.set(cp, seq)
    if (seq.length === 2 && !excluded.has(cp)) {
      comp.set(\`\${seq[0]}:\${seq[1]}\`, cp)
    }
  }

  cachedTables = {
    nfkcCasefoldMappings: nfkc,
    canonicalCombiningClasses: ccc,
    canonicalDecompositions: decomp,
    canonicalCompositions: comp,
  }
  return cachedTables
}
`

const output = fileURLToPath(new URL('../src/renderer/manager-collection-unicode-17.generated.ts', import.meta.url))
await writeFile(output, source)
console.log(`Wrote ${output}; ${nfkc.length} NFKC_CF mappings, ${composition.length} compositions.`)
