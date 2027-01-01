#!/usr/bin/env bun
/**
 * The basalt-swift-standard bin: writes the shared SwiftLint and swift-format base into the working directory, checks
 * that a repo keeps to it, and prints the path of a pinned Swift tool. Only tool uses the network.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

import { git } from '../release/git.ts'

import { packageFindings, projectFindings } from './manifests.ts'

const USAGE = `usage: basalt-swift-standard write
       basalt-swift-standard check
       basalt-swift-standard tool <swiftlint|xcodegen|periphery>

write  write .swiftlint.base.yml and .swift-format into the working directory; lineLength and indentation stay yours
check  exit 1 with one line per finding: a changed base, a .swiftlint.yml without it, a base rule switched off
       without a reason, a target without Swift 6 mode or warnings as errors
tool   print the path of the pinned binary, downloaded once into the user's cache`

const LINT_BASE = '.swiftlint.base.yml'
const LINT = '.swiftlint.yml'
const FORMAT = '.swift-format'
/** The keys of .swift-format that belong to the repo. */
const OWN_FORMAT = ['lineLength', 'indentation']
const RAW_ANIMATION = '\n  # Keep it last:'
const DOWNLOAD_MS = 300_000

const shipped = (file: string): string =>
  readFileSync(join(import.meta.dir, '../../swift', file), 'utf8')

interface Pin {
  version: string
  url: string
  sha256: string
  /** the binary inside the archive */
  bin: string
}

export interface Io {
  cwd: string
  env: Record<string, string | undefined>
  /** stand in for the shipped pins and the host's platform */
  pins?: Record<string, Pin>
  platform?: string
}

interface Repo {
  cwd: string
  /** the tracked files below the working directory that exist */
  files: string[]
  read: (file: string) => string
}

function open(cwd: string): Repo {
  const files = git(cwd, ['ls-files', '-z'])
    .split('\0')
    .filter((file) => file && existsSync(join(cwd, file)))
  return { cwd, files, read: (file) => readFileSync(join(cwd, file), 'utf8') }
}

const named = (repo: Repo, name: string): string[] =>
  repo.files.filter((file) => basename(file) === name)

/** The base for this repo: raw_animation only where a manifest names BasaltCore, which has basaltAnimation, or BasaltUI. */
function lintBase(repo: Repo): string {
  const base = shipped('swiftlint.base.yml')
  const manifests = [...named(repo, 'Package.swift'), ...named(repo, 'project.yml')]
  if (manifests.some((file) => /\bBasalt(?:Core|UI)\b/.test(repo.read(file)))) return base
  return base.slice(0, base.indexOf(RAW_ANIMATION) + 1)
}

/** The shared .swift-format with the repo's own keys of the current one. */
function format(current: string | null): Record<string, unknown> {
  const base = JSON.parse(shipped('swift-format.json')) as Record<string, unknown>
  const own = (current === null ? {} : JSON.parse(current)) as Record<string, unknown>
  for (const key of OWN_FORMAT) if (key in own) base[key] = own[key]
  return base
}

function write(repo: Repo): number {
  const current = existsSync(join(repo.cwd, FORMAT)) ? repo.read(FORMAT) : null
  // read first: a .swift-format that does not parse ends here, before anything is written
  const files = {
    [FORMAT]: `${JSON.stringify(format(current), null, 2)}\n`,
    [LINT_BASE]: lintBase(repo),
  }
  for (const [file, text] of Object.entries(files)) {
    writeFileSync(join(repo.cwd, file), text)
    console.log(`wrote ${file}`)
  }
  return 0
}

/** True where the line of an entry, or the comment right above it, says "basalt: <reason>". */
function excused(text: string, key: string, entry?: string): boolean {
  const lines = text.split('\n')
  const reason = (line: string | undefined) => /#\s*basalt:\s*\S/.test(line ?? '')
  const start = lines.findIndex((line) => line.startsWith(`${key}:`))
  let at = start
  if (entry !== undefined) {
    const next = lines.findIndex((line, index) => index > start && /^[^\s#-]/.test(line))
    const names = new RegExp(`(?<![\\w-])${RegExp.escape(entry)}(?![\\w-])`)
    at = lines.findIndex(
      (line, index) =>
        index >= start && (next === -1 || index < next) && names.test(line.replace(/#.*/, '')),
    )
  }
  if (start === -1 || at === -1) return false
  if (reason(lines[at])) return true
  for (let above = at - 1; /^\s*#/.test(lines[above] ?? ''); above--)
    if (reason(lines[above])) return true
  return false
}

/** The base rules a SwiftLint config switches off without a reason. */
function switchedOff(text: string, config: Record<string, unknown>, base: string): string[] {
  const { disabled_rules: off, custom_rules: own } = Bun.YAML.parse(base) as {
    disabled_rules: string[]
    custom_rules: Record<string, unknown>
  }
  const missing = 'without "# basalt: <reason>" on its line or above'
  const disabled = [config['disabled_rules'] ?? []].flat().map(String)
  return [
    ...disabled
      .filter((rule) => !off.includes(rule) && !excused(text, 'disabled_rules', rule))
      .map((rule) => `${rule} is switched off ${missing}`),
    ...Object.keys(config['custom_rules'] ?? {})
      .filter((rule) => rule in own && !excused(text, 'custom_rules', rule))
      .map((rule) => `${rule} replaces the rule of the base ${missing}`),
    ...['only_rules', 'child_config']
      .filter((key) => key in config && !excused(text, key))
      .map((key) => `${key} can switch off every rule of the base ${missing}`),
  ]
}

function lintFindings(repo: Repo, file: string, base: string): string[] {
  const text = repo.read(file)
  const config = (Bun.YAML.parse(text) ?? {}) as Record<string, unknown>
  const parent = String(config['parent_config']).replace(/^\.\//, '')
  return [
    // a .swiftlint.yml further down refines the one in the root and takes no parent of its own
    ...(file === LINT && parent !== LINT_BASE
      ? [`the base is not its parent: parent_config: ${LINT_BASE}`]
      : []),
    ...switchedOff(text, config, base),
  ]
}

function check(repo: Repo): number {
  const findings: string[] = []
  const look = (file: string, find: () => string[]) => {
    try {
      findings.push(...find().map((text) => `${file}: ${text}`))
    } catch (error) {
      findings.push(`${file}: cannot be read: ${String(error)}`)
    }
  }
  const root = (file: string, fix: string, find: () => string[]) =>
    look(file, () => (existsSync(join(repo.cwd, file)) ? find() : [`missing: ${fix}`]))
  const rewrite = 'run basalt-swift-standard write'
  const base = lintBase(repo)
  const differs = (same: boolean) => (same ? [] : [`differs from the shared base: ${rewrite}`])

  root(LINT_BASE, rewrite, () =>
    differs(Bun.deepEquals(Bun.YAML.parse(repo.read(LINT_BASE)), Bun.YAML.parse(base))),
  )
  root(FORMAT, rewrite, () => {
    const text = repo.read(FORMAT)
    return differs(Bun.deepEquals(JSON.parse(text), format(text)))
  })
  root(LINT, `create it with parent_config: ${LINT_BASE}`, () => lintFindings(repo, LINT, base))
  for (const file of named(repo, LINT))
    if (file !== LINT) look(file, () => lintFindings(repo, file, base))
  for (const file of named(repo, 'Package.swift'))
    look(file, () => packageFindings(file, repo.read(file), repo.files))
  for (const file of named(repo, 'project.yml')) look(file, () => projectFindings(file, repo.read))

  for (const finding of findings) console.log(finding)
  if (findings.length === 0) console.log('basalt-swift-standard: this repo keeps to the standard')
  return findings.length === 0 ? 0 : 1
}

/** Downloads and unpacks a tool beside its place in the cache, then moves it there whole. */
async function install(pin: Pin, place: string): Promise<void> {
  mkdirSync(join(place, '..'), { recursive: true })
  const work = mkdtempSync(`${place}.`)
  try {
    const response = await fetch(pin.url, { signal: AbortSignal.timeout(DOWNLOAD_MS) })
    if (!response.ok) throw new Error(`${pin.url} answered ${response.status}`)
    const archive = new Uint8Array(await response.arrayBuffer())
    const sum = new Bun.CryptoHasher('sha256').update(archive).digest('hex')
    if (sum !== pin.sha256)
      throw new Error(`wrong checksum for ${pin.url}: expected ${pin.sha256}, got ${sum}`)
    writeFileSync(join(work, 'archive.zip'), archive)
    const out = join(work, 'out')
    const unzip = Bun.spawnSync(['unzip', '-q', join(work, 'archive.zip'), '-d', out], {
      stderr: 'pipe',
    })
    if (unzip.exitCode !== 0) throw new Error(`unzip: ${unzip.stderr.toString().trim()}`)
    chmodSync(join(out, pin.bin), 0o755)
    try {
      renameSync(out, place)
    } catch (error) {
      // another run was faster: its copy passed the same checksum
      if (!existsSync(join(place, pin.bin))) throw error
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

async function tool(name: string, pin: Pin, io: Io): Promise<number> {
  const platform = io.platform ?? `${process.platform}-${process.arch}`
  if (platform !== 'darwin-arm64')
    throw new Error(`${name} is pinned for darwin-arm64 only, this is ${platform}`)
  const cache = io.env['XDG_CACHE_HOME'] || join(io.env['HOME'] || homedir(), '.cache')
  const place = join(cache, 'basalt-config', `${name}-${pin.version}`)
  const bin = join(place, pin.bin)
  if (!existsSync(bin)) {
    console.error(`basalt-swift-standard: fetching ${name} ${pin.version}`)
    await install(pin, place)
  }
  console.log(bin)
  return 0
}

export async function main(argv: string[], io: Io): Promise<number> {
  const [verb, name, ...rest] = argv
  if (argv.length === 1 && (verb === '--help' || verb === '-h')) {
    console.log(USAGE)
    return 0
  }
  try {
    if (verb === 'write' && name === undefined) return write(open(io.cwd))
    if (verb === 'check' && name === undefined) return check(open(io.cwd))
    if (verb === 'tool' && name !== undefined && rest.length === 0) {
      const pins = io.pins ?? (JSON.parse(shipped('tools.json')) as Record<string, Pin>)
      const pin = Object.hasOwn(pins, name) ? pins[name] : undefined
      if (pin) return await tool(name, pin, io)
    }
  } catch (error) {
    console.error(
      `basalt-swift-standard: ${error instanceof Error ? error.message : String(error)}`,
    )
    return 1
  }
  console.error(USAGE)
  return 2
}

if (import.meta.main)
  process.exit(await main(process.argv.slice(2), { cwd: process.cwd(), env: process.env }))
