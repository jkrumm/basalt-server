#!/usr/bin/env bun
/**
 * The basalt-rust bin: adds the shared Rust base to the workspace in the working directory, and checks that a repo keeps
 * to it. It reads files and git's file list, and needs no Rust toolchain.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'

import { git } from '../release/git.ts'

import { addItems, addKey, entry, scan } from './toml.ts'

const USAGE = `usage: basalt-rust write
       basalt-rust check

write  add the missing base files and keys to the workspace in the working directory; an existing value stays
check  exit 1 with one line per finding: a missing base file or key, a weaker value without "# basalt: <reason>" on
       its line, a crate root without #![forbid(unsafe_code)]`

const MANIFEST = 'Cargo.toml'

/** Each file of the base: the shipped one, and the names a repo may hold it under, the first being the one written. */
const FILES: [shipped: string, names: [string, ...string[]]][] = [
  ['lints.toml', [MANIFEST]],
  ['clippy.toml', ['clippy.toml', '.clippy.toml']],
  ['deny.toml', ['deny.toml']],
  ['rust-toolchain.toml', ['rust-toolchain.toml', 'rust-toolchain']],
  ['cargo-config.toml', ['.cargo/config.toml', '.cargo/config']],
]

type Node = Record<string, unknown>

const node = (value: unknown): Node =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Node) : {}

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])

const get = (from: unknown, path: string[]): unknown =>
  path.reduce((at, key) => node(at)[key], from)

const parse = (text: string): Node => node(Bun.TOML.parse(text))

/** A value as TOML writes it inline. */
function toml(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(toml).join(', ')}]`
  if (typeof value !== 'object' || value === null) return JSON.stringify(value)
  const pairs = Object.entries(value).map(([key, item]) => `${key} = ${toml(item)}`)
  return `{ ${pairs.join(', ')} }`
}

const LEVELS = ['allow', 'warn', 'deny', 'forbid']
const rank = (level: unknown): number => LEVELS.indexOf(String(level))
const lower = (base: unknown, actual: unknown): boolean => rank(actual) < rank(base)

function weakerLint(base: unknown, actual: unknown): boolean {
  const read = (value: unknown) => ({
    level: typeof value === 'string' ? value : node(value)['level'],
    priority: Number(node(value)['priority'] ?? 0),
  })
  const [want, have] = [read(base), read(actual)]
  // a group has to stay below the single lints, and a single lint above the group
  const order = want.priority < 0 ? have.priority > want.priority : have.priority < want.priority
  return rank(have.level) < rank(want.level) || order
}

const UNITS: Record<string, number> = {
  second: 1,
  minute: 60,
  hour: 3600,
  day: 86_400,
  week: 604_800,
  month: 2_592_000,
}

/** A Cargo duration such as "7 days" in seconds; 0 for anything else. */
function seconds(value: unknown): number {
  const found = /^(\d+)\s*(second|minute|hour|day|week|month)s?$/.exec(String(value))
  return found ? Number(found[1]) * (UNITS[found[2] ?? ''] ?? 0) : 0
}

/** True for a channel that is not a release number at or above the base's. */
function older(base: unknown, actual: unknown): boolean {
  if (!/^\d+\.\d+(\.\d+)?$/.test(String(actual))) return true
  return Bun.semver.order(String(actual).replace(/^(\d+\.\d+)$/, '$1.0'), String(base)) < 0
}

/** How a value of a key compares; a key without an entry only has to be there. */
const WEAKER: Record<string, (base: unknown, actual: unknown) => boolean> = {
  'too-many-lines-threshold': (base, actual) => Number(actual) > Number(base),
  'bans.multiple-versions': lower,
  'bans.wildcards': lower,
  'sources.unknown-registry': lower,
  'sources.unknown-git': lower,
  'toolchain.channel': older,
  'registry.global-min-publish-age': (base, actual) => seconds(actual) < seconds(base),
}

/** Arrays where each entry of the base has to be there, and what names an entry. A repo's own entries stay. */
const ENTRIES: Record<string, (item: unknown) => unknown> = {
  'disallowed-methods': (item) => node(item)['path'] ?? item,
  'graph.targets': (item) => node(item)['triple'] ?? item,
  'toolchain.components': (item) => item,
}

/** The keys of a shipped file with their values; a lint's table is one value. */
function leaves(from: Node, at: string[] = []): [string[], unknown][] {
  return Object.entries(from).flatMap(([key, value]) => {
    const path = [...at, key]
    const lint = path[1] === 'lints' && path.length === 4
    return !lint && Object.keys(node(value)).length > 0
      ? leaves(node(value), path)
      : [[path, value] as [string[], unknown]]
  })
}

const excused = (comment: string | undefined): boolean => /#\s*basalt:\s*\S/.test(comment ?? '')

/** What one file lacks. With write it is added to the text; the findings are what is left. */
function compare(
  shipped: string,
  source: string,
  write: boolean,
): { text: string; findings: string[] } {
  let text = source
  const findings: string[] = []
  for (const [path, base] of leaves(parse(shipped))) {
    const lint = path[1] === 'lints'
    const name = path.join('.')
    const actual = get(parse(text), path)
    const add = (next: string | null, finding: string) => {
      if (write && next !== null) text = next
      else findings.push(write ? `${finding}, add it by hand` : finding)
    }
    if (actual === undefined) {
      add(addKey(text, path, toml(base)), `${name} is missing`)
      continue
    }
    const identify = ENTRIES[name]
    if (identify) {
      const have = new Set(list(actual).map(identify))
      const lacks = list(base).filter((item) => !have.has(identify(item)))
      if (lacks.length > 0)
        add(
          addItems(text, path, lacks.map(toml)),
          `${name} lacks ${lacks.map((item) => String(identify(item))).join(', ')}`,
        )
      continue
    }
    const weaker = lint ? weakerLint(base, actual) : WEAKER[name]?.(base, actual)
    if (!write && weaker && !excused(entry(text, path)?.comment))
      findings.push(
        `${name} is ${toml(actual)}, weaker than ${toml(base)}, without "# basalt: <reason>" on its line`,
      )
  }
  return { text, findings }
}

interface Crate {
  name: string
  /** the manifest, relative to the working directory */
  manifest: string
  data: Node
}

/** The crates of the workspace in the working directory, and every file below it that git does not ignore. */
function workspace(cwd: string): { crates: Crate[]; files: Set<string> } {
  if (!existsSync(join(cwd, MANIFEST)))
    throw new Error(`no ${MANIFEST} here: run it in the root of the Cargo workspace`)
  const files = new Set(
    git(cwd, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])
      .split('\0')
      .filter((file) => file && existsSync(join(cwd, file))),
  )
  const root = node(parse(readFileSync(join(cwd, MANIFEST), 'utf8'))['workspace'])
  const excluded = list(root['exclude']).map((path) => posix.normalize(String(path)))
  const crates = [...files]
    .filter((file) => posix.basename(file) === MANIFEST)
    .filter((file) => !excluded.some((dir) => file.startsWith(`${dir}/`)))
    .flatMap((manifest) => {
      const data = parse(readFileSync(join(cwd, manifest), 'utf8'))
      // a manifest with a workspace of its own further down is another workspace
      if (!data['package'] || (manifest !== MANIFEST && data['workspace'])) return []
      return [{ name: String(node(data['package'])['name']), manifest, data }]
    })
  return { crates, files }
}

/** The source files Cargo compiles as the root of a crate. */
function crateRoots(crate: Crate, files: Set<string>): string[] {
  const dir = posix.dirname(crate.manifest)
  const at = (path: unknown) => posix.join(dir, String(path))
  const pack = node(crate.data['package'])
  const lib = node(crate.data['lib'])['path']
  const named = ['bin', 'test', 'example', 'bench'].flatMap((kind) =>
    list(crate.data[kind]).flatMap((target) => node(target)['path'] ?? []),
  )
  const folders = [
    ['src/bin', 'autobins'],
    ['tests', 'autotests'],
    ['examples', 'autoexamples'],
    ['benches', 'autobenches'],
  ].flatMap(([folder, auto]) => (pack[auto as string] === false ? [] : [folder]))
  const found = new RegExp(`^(${folders.join('|') || '(?!)'})/([^/]+\\.rs|[^/]+/main\\.rs)$`)
  const inside = [...files].filter((file) => dir === '.' || file.startsWith(`${dir}/`))
  const roots = [
    at(lib ?? 'src/lib.rs'),
    at('src/main.rs'),
    at(typeof pack['build'] === 'string' ? pack['build'] : 'build.rs'),
    ...named.map(at),
    ...inside.filter((file) => found.test(dir === '.' ? file : file.slice(dir.length + 1))),
  ]
  return [...new Set(roots)].filter((file) => files.has(file))
}

const FORBID = /#!\[\s*forbid\s*\([^\]]*\bunsafe_code\b[^\]]*\]/
const COMMENT = /\/\/[^\n]*|\/\*[\s\S]*?\*\//g

/** The base files of the working directory, added to where write says so. */
function files(cwd: string, write: boolean): string[] {
  return FILES.flatMap(([shipped, names]) => {
    const base = readFileSync(join(import.meta.dir, '../../rust', shipped), 'utf8')
    const present = names.find((name) => existsSync(join(cwd, name)))
    const file = present ?? names[0]
    if (!present && !write) return [`${file}: missing: run basalt-rust write`]
    try {
      const source = present ? readFileSync(join(cwd, file), 'utf8') : ''
      // a new file is the shipped one as it is, comments included
      const result = present ? compare(base, source, write) : { text: base, findings: [] }
      if (result.text !== source) {
        parse(result.text)
        mkdirSync(dirname(join(cwd, file)), { recursive: true })
        writeFileSync(join(cwd, file), result.text)
        console.log(`wrote ${file}`)
      }
      return result.findings.map((finding) => `${file}: ${finding}`)
    } catch (error) {
      return [`${file}: cannot be read: ${String(error)}`]
    }
  })
}

/** A crate takes the workspace's lints only where its manifest says so. */
function inherit(cwd: string, crate: Crate, write: boolean): string[] {
  const path = join(cwd, crate.manifest)
  const text = readFileSync(path, 'utf8')
  const lints = parse(text)['lints']
  if (node(lints)['workspace'] === true) return []
  const finding = `${crate.manifest}: lints.workspace is missing, so ${crate.name} takes none of the base`
  if (lints !== undefined) {
    const own = scan(text).find((e) => e.path[0] === 'lints')
    return excused(own?.comment) ? [] : [finding]
  }
  const next = addKey(text, ['lints', 'workspace'], 'true')
  if (!write || next === null) return [finding]
  writeFileSync(path, next)
  console.log(`wrote ${crate.manifest}`)
  return []
}

function unsafe(cwd: string, crates: Crate[], tracked: Set<string>): string[] {
  const root = parse(readFileSync(join(cwd, MANIFEST), 'utf8'))
  const allowed = list(get(root, ['workspace', 'metadata', 'basalt', 'unsafe-crates']))
  return crates
    .filter((crate) => !allowed.includes(crate.name))
    .flatMap((crate) => crateRoots(crate, tracked))
    .filter((file) => !FORBID.test(readFileSync(join(cwd, file), 'utf8').replace(COMMENT, '')))
    .map(
      (file) =>
        `${file}: no #![forbid(unsafe_code)]; a crate that needs unsafe is named in [workspace.metadata.basalt] unsafe-crates`,
    )
}

function run(cwd: string, write: boolean): number {
  const { crates, files: tracked } = workspace(cwd)
  const findings = [
    ...files(cwd, write),
    ...crates.flatMap((crate) => inherit(cwd, crate, write)),
    ...(write ? [] : unsafe(cwd, crates, tracked)),
  ]
  for (const finding of findings) console.log(finding)
  if (findings.length === 0 && !write) console.log('basalt-rust: this repo keeps to the base')
  return findings.length === 0 ? 0 : 1
}

export function main(argv: string[], cwd: string): number {
  const [verb, ...rest] = argv
  if (rest.length === 0 && (verb === '--help' || verb === '-h')) {
    console.log(USAGE)
    return 0
  }
  if (rest.length > 0 || (verb !== 'write' && verb !== 'check')) {
    console.error(USAGE)
    return 2
  }
  try {
    return run(cwd, verb === 'write')
  } catch (error) {
    console.error(`basalt-rust: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2), process.cwd()))
