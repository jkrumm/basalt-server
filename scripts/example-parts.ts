/**
 * The reference app is the example service: every value a subpath of `basalt-server` exports is imported by the
 * app's source or tests, and `apps/reference/docs/example.md` names it with the file that uses it and a test.
 * Types are not checked: only a value shows that a part runs.
 *
 * usage: bun scripts/example-parts.ts      Exit 1 lists what is unused or undocumented.
 */
import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const PACKAGE = join(ROOT, 'packages/server')
const APP = join(ROOT, 'apps/reference')
export const DOC = join(APP, 'docs/example.md')

/** What the app is not asked to show, and why. A new entry needs a reason a reader can check. */
export const NOT_SHOWN: Readonly<Record<string, string>> = {
  '.': 'a placeholder with no export',
  './process': 'the reference app runs no child process; the package test runs the real runner',
  './test/node': 'the test kit of a server on Node; the reference app runs on Bun',
  './sqlite': 'the reference app is Postgres; the package tests run it on bun:sqlite',
  './test/sqlite': 'the reference app is Postgres; the package tests run it on bun:sqlite',
}

/** Subpaths that are configuration files: the app shows them by naming them in its own config. */
const CONFIG_SUBPATHS = [
  './oxlint.json',
  './oxlint-effect.json',
  './oxlint-strict.json',
  './tsconfig-strict.json',
  './versions.json',
]

export type Parts = Readonly<Record<string, readonly string[]>>

/** A part that two subpaths export is one part: `./tokens` and `./elysia` hand out the same `parseTokens`. */
export type Package = {
  readonly parts: Parts
  readonly same: Readonly<Record<string, readonly string[]>>
}

/** The value exports of each subpath that has code, by subpath, and which of them are the same value. */
export async function packageParts(): Promise<Package> {
  const manifest = JSON.parse(await readFile(join(PACKAGE, 'package.json'), 'utf8')) as {
    exports: Record<string, string | { default: string }>
  }
  const values = new Map<string, unknown>()
  const parts: Record<string, string[]> = {}
  for (const [subpath, target] of Object.entries(manifest.exports)) {
    if (subpath in NOT_SHOWN || CONFIG_SUBPATHS.includes(subpath)) continue
    const file = join(PACKAGE, typeof target === 'string' ? target : target.default)
    const loaded = (await import(file)) as Record<string, unknown>
    parts[subpath] = Object.keys(loaded).toSorted()
    for (const [name, value] of Object.entries(loaded)) values.set(`${subpath}:${name}`, value)
  }
  const same: Record<string, string[]> = {}
  for (const [key, value] of values) {
    const name = key.slice(key.indexOf(':') + 1)
    same[key] = [...values]
      .filter(
        ([other, each]) => other !== key && other.endsWith(`:${name}`) && Object.is(each, value),
      )
      .map(([other]) => other)
  }
  return { parts, same }
}

async function sources(dir: string): Promise<string[]> {
  const found: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) found.push(...(await sources(path)))
    else if (/\.(ts|mts)$/.test(entry.name)) found.push(path)
  }
  return found
}

/** What each file of `dirs` imports from `basalt-server/*`: subpath to names to the files that import them. */
export async function importsOf(
  dirs: readonly string[],
): Promise<Map<string, Map<string, string[]>>> {
  // TypeScript 7 has no script API, and the files are formatted: one `import ... from '...'` statement each.
  const statement = /^import\s+(type\s+)?([^'"]*?)\s+from\s+'basalt-server\/([^']+)'/gms
  const imports = new Map<string, Map<string, string[]>>()
  for (const file of (await Promise.all(dirs.map(sources))).flat()) {
    for (const match of (await readFile(file, 'utf8')).matchAll(statement)) {
      const [, typeOnly, clause = '', path = ''] = match
      if (typeOnly) continue
      const subpath = `./${path}`
      const braces = /^\{([^}]*)\}$/s.exec(clause)
      if (!braces)
        throw new Error(
          `${relative(ROOT, file)}: import basalt-server/${path} by name, so this check can see it`,
        )
      const names = imports.get(subpath) ?? new Map<string, string[]>()
      imports.set(subpath, names)
      for (const element of (braces[1] ?? '').split(',')) {
        const name = element.trim().replace(/\s+as\s+.*$/s, '')
        if (name === '' || name.startsWith('type ')) continue
        names.set(name, [...(names.get(name) ?? []), relative(ROOT, file)])
      }
    }
  }
  return imports
}

/** The rows of the page's table: part, file, test. A part may name several files. */
export function documented(markdown: string): Map<string, { files: string[]; tests: string[] }> {
  const rows = new Map<string, { files: string[]; tests: string[] }>()
  for (const line of markdown.split('\n')) {
    const cells = line.split('|').map((cell) => cell.trim())
    if (cells.length < 5 || !cells[1]?.startsWith('`')) continue
    const paths = (cell: string) =>
      [...cell.matchAll(/`([^`]+\.ts)`/g)].map((match) => match[1] ?? '')
    for (const part of cells[1].matchAll(/`([\w/.-]+)`/g)) {
      rows.set(part[1] ?? '', { files: paths(cells[2] ?? ''), tests: paths(cells[3] ?? '') })
    }
  }
  return rows
}

export type Findings = string[]

/** Every wrong thing, one line each, or an empty list. */
export async function check(
  { parts, same }: Package,
  used: Awaited<ReturnType<typeof importsOf>>,
  markdown: string,
  root = APP,
): Promise<Findings> {
  const findings: Findings = []
  const rows = documented(markdown)
  const importers = (key: string) => {
    const subpath = key.slice(0, key.indexOf(':'))
    const name = key.slice(key.indexOf(':') + 1)
    return used.get(subpath)?.get(name) ?? []
  }
  const seen = new Set<string>()
  for (const [subpath, names] of Object.entries(parts)) {
    for (const name of names) {
      const key = `${subpath}:${name}`
      // The first subpath that exports a value speaks for the others.
      if (same[key]?.some((other) => seen.has(other))) continue
      seen.add(key)
      const users = [key, ...(same[key] ?? [])].flatMap(importers)
      if (users.length === 0) findings.push(`${key}: no file of apps/reference imports it`)
      const row = rows.get(name) ?? rows.get(key)
      if (!row) {
        findings.push(`${key}: missing from docs/example.md`)
        continue
      }
      if (row.files.length === 0) findings.push(`${key}: docs/example.md names no file`)
      if (row.tests.length === 0) findings.push(`${key}: docs/example.md names no test`)
      for (const path of [...row.files, ...row.tests]) {
        if (!existsSync(join(root, path))) findings.push(`${key}: ${path} does not exist`)
      }
      for (const path of row.files) {
        if (users.length > 0 && !users.some((user) => user.endsWith(path))) {
          findings.push(`${key}: ${path} does not import it`)
        }
      }
    }
  }
  return findings
}

export async function run(print: (text: string) => void): Promise<number> {
  const markdown = existsSync(DOC) ? await readFile(DOC, 'utf8') : ''
  const findings = await check(
    await packageParts(),
    await importsOf([join(APP, 'src'), join(APP, 'test')]),
    markdown,
  )
  if (findings.length === 0) return 0
  print(findings.join('\n'))
  return 1
}

if (import.meta.main) process.exit(await run(console.error))
