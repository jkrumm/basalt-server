/**
 * The consumer check: packs every package, installs the tarballs into a scratch worktree of a
 * server that sits beside this repo and runs that server's own `make check` there. A tool pin that
 * clashes, a preset the server's lint cannot resolve or an import that fails from a tarball shows
 * before the release. The server's working tree, index, stashes and branches stay as they are.
 *
 * A dev-host tool: it needs the server checked out under $HOME/SourceRoot.
 *
 * A package-dir with its own bun.lock is installed there, not at the root: no root install reaches
 * it, and a root run that cannot reach such a package is refused. In a workspace the root gets only
 * the packages it declares itself (an added one reads as an unused dependency there): a root run is
 * refused, naming PKG, when only a workspace declares one, or when nothing declares any. make-target is the part of the
 * server's gate to run, for a server whose `check` also builds what the packages never reach: a full
 * gate costs minutes and over 1 GiB, so name the target that covers the package-dir. A target that
 * runs nothing is refused.
 *
 * The scratch worktree is of the commit `origin/HEAD` names as last fetched (else the local `master`
 * or `main`). There a server lagging a basalt-config tool pin is aligned to the tree's (beside
 * `@effect/tsgo` as a whole `effect-tools.json` set), each package is packed at the exact version the
 * server pins it to (a range keeps its own), and a dependency of the release in the server's
 * `bun.lock` that the tree made an optional peer is declared, as `MIGRATING.md` asks of an upgrading
 * server. A red result is a finding about the packages or the server. It is no part of `make check`
 * or CI.
 *
 * usage: bun scripts/consumer-check.ts <name> [package-dir] [make-target]
 *        (package-dir: default the root; make-target: default check)
 */
import { existsSync } from 'node:fs'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { constants, homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import { directories, packPackages, type Packed } from './pack-test.ts'

const USAGE = 'make consumer-check REPO=<name> [PKG=<dir>] [TARGET=<make target>]'
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
/** The package whose tool pins a server's scratch copy is aligned to. */
const BASE = 'basalt-config'
type Signal = (typeof SIGNALS)[number]
type Manifest = Record<string, unknown>

export type Options = {
  /** The directory the server names are read from. */
  sources?: string
  /** The packages to pack; default every directory under packages/. */
  packageDirs?: string[]
  log?: (line: string) => void
  /** Where the install and the gate write. */
  output?: 'inherit' | 'ignore'
  /** How long a stopped gate gets after SIGTERM before SIGKILL. */
  graceMs?: number
  /** Where the signals arrive. */
  signals?: SignalSource
}

export type SignalSource = {
  on(signal: Signal, listener: () => void): unknown
  off(signal: Signal, listener: () => void): unknown
}

/** Aborts with the signal's name. The listeners stay until detached, so a second Ctrl-C cannot cut the cleanup short. */
export function onSignals(controller: AbortController, source: SignalSource): () => void {
  const listeners = SIGNALS.map((signal) => {
    const listener = () => controller.abort(signal)
    source.on(signal, listener)
    return () => source.off(signal, listener)
  })
  return () => {
    for (const detach of listeners) detach()
  }
}

/** What an outer `make`, a git hook or a factory step set for this repo and the server must not see. */
function childEnv(): Record<string, string | undefined> {
  const env = { ...process.env }
  for (const key of [
    'MAKEFLAGS',
    'MFLAGS',
    'MAKELEVEL',
    'MAKEOVERRIDES',
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'FACTORY_JUNIT_DIR',
    'REPO',
    'PKG',
    'TARGET',
  ]) {
    delete env[key]
  }
  return env
}

// `detached` gives git its own process group: a Ctrl-C at the terminal must not cut a worktree
// command in half, which would leave a locked entry in the server that `prune` skips.
async function git(repo: string, ...args: string[]): Promise<{ code: number; output: string }> {
  const child = Bun.spawn(['git', '-C', repo, ...args], {
    env: childEnv(),
    stdout: 'pipe',
    stderr: 'pipe',
    detached: true,
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { code, output: (code === 0 ? stdout : stderr).trim() }
}

/** The whole group, so a signal reaches what `make` started. A group that is gone is no error. */
function signalGroup(pid: number, signal: Signal | 'SIGKILL'): void {
  try {
    process.kill(-pid, signal)
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error
  }
}

type RunOptions = { signal: AbortSignal; output: 'inherit' | 'ignore'; graceMs: number }

/** Runs a command in its own process group and stops that group when the check is aborted. */
async function run(command: string[], cwd: string, options: RunOptions): Promise<number> {
  const { signal, output, graceMs } = options
  signal.throwIfAborted()
  const child = Bun.spawn(command, {
    cwd,
    env: childEnv(),
    stdin: 'ignore',
    stdout: output,
    stderr: output,
    detached: true,
  })
  let force: ReturnType<typeof setTimeout> | undefined
  const stop = () => {
    signalGroup(child.pid, 'SIGTERM')
    force = setTimeout(() => signalGroup(child.pid, 'SIGKILL'), graceMs)
  }
  signal.addEventListener('abort', stop, { once: true })
  try {
    const code = await child.exited
    // What outlives the command, after a green or red run too, would keep writing into the
    // directory about to be removed.
    signalGroup(child.pid, 'SIGKILL')
    signal.throwIfAborted()
    return code
  } finally {
    signal.removeEventListener('abort', stop)
    clearTimeout(force)
  }
}

/** The server's repository; throws for anything that is not a plain name of one under `sources`. */
export function serverRepo(sources: string, name: string): string {
  if (name === '') throw new Error(`REPO is missing: ${USAGE}`)
  if (name.includes('/') || name.includes('\\') || name.includes('..') || name === '.') {
    throw new Error(`REPO must be a directory name under ${sources}, not a path: "${name}"`)
  }
  const repo = join(sources, name)
  if (!existsSync(join(repo, '.git'))) throw new Error(`${repo} is not a git repository`)
  return repo
}

function insideRoot(root: string, dir: string): boolean {
  const path = relative(root, resolve(root, dir))
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path)
}

/** The commit at the tip of the default branch: what origin/HEAD names, else master, else main. */
async function defaultTip(repo: string): Promise<{ ref: string; sha: string }> {
  const head = await git(repo, 'symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD')
  const candidates = [
    ...(head.code === 0 ? [head.output] : []),
    'refs/heads/master',
    'refs/heads/main',
  ]
  for (const ref of candidates) {
    const commit = await git(repo, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`)
    if (commit.code === 0) return { ref, sha: commit.output }
  }
  throw new Error(`${repo} has no default branch: no origin/HEAD, master or main`)
}

async function readManifest(path: string): Promise<Manifest> {
  const json: unknown = await Bun.file(path).json()
  if (!isRecord(json)) throw new Error(`${path} is not a JSON object`)
  return json
}

function isRecord(value: unknown): value is Manifest {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The section that already declares the package, so a dev dependency stays one; else `dependencies`. */
function declare(manifest: Manifest, name: string, specifier: string): void {
  const sections = ['dependencies', 'devDependencies', 'optionalDependencies']
  const section =
    sections.find((key) => {
      const entries = manifest[key]
      return isRecord(entries) && name in entries
    }) ?? 'dependencies'
  const entries = manifest[section]
  manifest[section] = { ...(isRecord(entries) ? entries : {}), [name]: specifier }
}

const EXACT_VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/
const SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']

/**
 * The exact version the server pins each package to, read from its default branch. A consumer's
 * peer check compares the installed copy with that pin, so each tarball is packed at it. A range
 * pins nothing and leaves the package's own version.
 */
async function pinnedVersions(worktree: string, pkg: string): Promise<Record<string, string>> {
  const pins: Record<string, string> = {}
  for (const path of [join(worktree, 'package.json'), join(worktree, pkg, 'package.json')]) {
    if (!existsSync(path)) continue
    const manifest = await readManifest(path)
    for (const section of SECTIONS) {
      const entries = manifest[section]
      if (!isRecord(entries)) continue
      for (const [name, spec] of Object.entries(entries)) {
        if (typeof spec === 'string' && EXACT_VERSION.test(spec)) pins[name] = spec
      }
    }
  }
  return pins
}

/** Where the install runs: a package with a lockfile of its own is installed by itself. */
function installRoot(worktree: string, pkg: string): string {
  const dir = resolve(worktree, pkg)
  return existsSync(join(dir, 'bun.lock')) ? dir : worktree
}

function declares(manifest: Manifest, names: string[]): boolean {
  return SECTIONS.some((section) => {
    const entries = manifest[section]
    return isRecord(entries) && names.some((name) => name in entries)
  })
}

/** True when the root names workspaces, which Bun installs with it. */
function isWorkspaceRoot(root: Manifest): boolean {
  return root['workspaces'] !== undefined
}

function inWorkspaces(root: Manifest, dir: string): boolean {
  const field = root['workspaces']
  const patterns: unknown = isRecord(field) ? field['packages'] : field
  if (!Array.isArray(patterns)) return false
  return patterns.some((pattern) => typeof pattern === 'string' && new Bun.Glob(pattern).match(dir))
}

/**
 * A run at a root that does not declare a packed package, which a directory below it declares: a
 * workspace, where adding it to the root reads as an unused dependency, or a package with its own
 * lockfile, which no root install reaches. Refused, naming that directory. A workspace where nothing
 * declares a packed package is refused too: the gate would never load a tarball.
 */
async function refuseRootRun(worktree: string, names: string[]): Promise<void> {
  const path = join(worktree, 'package.json')
  if (!existsSync(path)) return
  const root = await readManifest(path)
  const missing = names.filter((name) => !declares(root, [name]))
  if (missing.length === 0) return
  const tracked = await git(worktree, 'ls-files', '--', '*/package.json')
  if (tracked.code !== 0) throw new Error(`git ls-files failed: ${tracked.output}`)
  const found = new Set<string>()
  const dirs: string[] = []
  for (const file of tracked.output.split('\n').filter(Boolean)) {
    const dir = dirname(file)
    const ownInstall = installRoot(worktree, dir) !== worktree
    if (!ownInstall && !inWorkspaces(root, dir)) continue
    const manifest = await readManifest(join(worktree, file))
    const named = missing.filter((name) => declares(manifest, [name]))
    if (named.length === 0) continue
    dirs.push(dir)
    for (const name of named) found.add(name)
  }
  if (dirs.length === 0) {
    if (!isWorkspaceRoot(root) || missing.length < names.length) return
    throw new Error(`nothing in this workspace declares ${names.join(', ')}: pass PKG=<dir>`)
  }
  const choices = dirs.map((dir) => `PKG=${dir}`).join(' or ')
  throw new Error(`the root does not declare ${[...found].join(', ')}: pass ${choices}`)
}

/** The tool pins the packed base holds, from its own manifest in the tree; none when no base is packed. */
async function basePins(packageDirs: string[]): Promise<Record<string, string>> {
  for (const dir of packageDirs) {
    const manifest = await readManifest(join(dir, 'package.json'))
    if (manifest['name'] !== BASE) continue
    const pins = manifest['toolPins']
    return isRecord(pins) ? stringEntries(pins) : {}
  }
  return {}
}

/** The package whose `effect-tools.json` names the Effect lint sets. */
const SERVER = 'basalt-server'
/** `@effect/tsgo` runs only named versions of these, so beside it neither moves alone. */
const EFFECT_LINT = ['oxlint', 'oxlint-tsgolint']
/** The one of them the base pins; the set names the other (`oxlint-tsgolint` is no pin of the base). */
const BASE_LINT = 'oxlint'

/** The Effect lint set of the packed server that holds the base's pins; none when no set does. */
async function effectSet(
  packageDirs: string[],
  pins: Record<string, string>,
): Promise<Record<string, string> | undefined> {
  for (const dir of packageDirs) {
    const manifest = await readManifest(join(dir, 'package.json'))
    const path = join(dir, 'effect-tools.json')
    if (manifest['name'] !== SERVER || !existsSync(path)) continue
    const sets = (await readManifest(path))['sets']
    if (!Array.isArray(sets)) throw new Error(`${path} has no sets`)
    const found = sets.filter(isRecord).find((set) => set[BASE_LINT] === pins[BASE_LINT])
    return found && stringEntries(found)
  }
  return undefined
}

function stringEntries(record: Manifest): Record<string, string> {
  return Object.fromEntries(
    Object.entries(record).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  )
}

/**
 * What a manifest is moved to. One with the Effect lint that lags on its tools moves as a whole
 * set, so its pin compare passes and its `@effect/tsgo` accepts the oxlint; with no set for the
 * base's pins, or a `catalog:` entry among them, it keeps its own.
 */
function wantedPins(
  manifest: Manifest,
  pins: Record<string, string>,
  set: Record<string, string> | undefined,
): Record<string, string> {
  if (!declares(manifest, ['@effect/tsgo'])) return pins
  const asked = ['dependencies', 'devDependencies'].flatMap((section) => {
    const entries = manifest[section]
    return isRecord(entries) ? Object.entries(stringEntries(entries)) : []
  })
  // A `catalog:` entry is never rewritten, so nothing beside it moves either.
  const catalog = asked.some(
    ([tool, spec]) =>
      ['@effect/tsgo', ...EFFECT_LINT].includes(tool) && spec.startsWith('catalog:'),
  )
  const lags = asked.some(([tool, spec]) => tool === BASE_LINT && spec !== pins[tool])
  if (!catalog && !lags) return pins
  if (!catalog && set) return { ...pins, ...set }
  return Object.fromEntries(Object.entries(pins).filter(([tool]) => !EFFECT_LINT.includes(tool)))
}

/**
 * A server that lags the base's tool pins asks for the versions it had, and its own pin compare
 * fails on them before the rest of its gate runs. The scratch copy asks for the tree's, so the gate
 * reaches its later steps; the server's own tree keeps its pins.
 */
function alignToolPins(manifest: Manifest, pins: Record<string, string>): void {
  // Bun's pin is the manager and its types, not a package named bun.
  const { bun, ...tools } = pins
  const wanted = bun === undefined ? tools : { ...tools, '@types/bun': bun }
  for (const section of ['dependencies', 'devDependencies']) {
    const entries = manifest[section]
    if (!isRecord(entries)) continue
    for (const [tool, version] of Object.entries(wanted)) {
      const asked = entries[tool]
      if (typeof asked === 'string' && !asked.startsWith('catalog:')) entries[tool] = version
    }
  }
  const manager = manifest['packageManager']
  if (bun !== undefined && typeof manager === 'string' && manager.startsWith('bun@')) {
    manifest['packageManager'] = `bun@${bun}`
  }
}

/**
 * What the releases the server locked installed by themselves and the packed packages leave to the
 * server: a dependency that is now an optional peer. A server declares it when it upgrades
 * (MIGRATING.md), so its scratch copy does too, at the peer's version. Read before the install,
 * which rewrites the lockfile.
 */
async function leftToServer(
  base: string,
  packageDirs: string[],
  takes: (name: string) => boolean,
): Promise<Record<string, string>> {
  const path = join(base, 'bun.lock')
  if (!existsSync(path)) return {}
  const lock: unknown = Bun.JSONC.parse(await Bun.file(path).text())
  const locked = isRecord(lock) && isRecord(lock['packages']) ? lock['packages'] : {}
  const entries = Object.values(locked).filter((entry): entry is unknown[] => Array.isArray(entry))
  const left: Record<string, string> = {}
  for (const dir of packageDirs) {
    const manifest = await readManifest(join(dir, 'package.json'))
    const peers = manifest['peerDependencies']
    const meta = manifest['peerDependenciesMeta']
    if (!isRecord(peers) || !isRecord(meta) || !takes(String(manifest['name']))) continue
    const kept = isRecord(manifest['dependencies']) ? manifest['dependencies'] : {}
    for (const [id, ...rest] of entries) {
      if (typeof id !== 'string' || !id.startsWith(`${String(manifest['name'])}@`)) continue
      const released = rest.find(isRecord)?.['dependencies']
      if (!isRecord(released)) continue
      for (const [name, spec] of Object.entries(stringEntries(peers))) {
        const flags = meta[name]
        const optional = isRecord(flags) && flags['optional'] === true
        if (optional && name in released && !(name in kept)) left[name] = spec
      }
    }
  }
  return left
}

/** Points the server at the tarballs and returns the manifests it changed. */
async function useTarballs(
  worktree: string,
  base: string,
  pkg: string,
  packed: Packed[],
  pins: Record<string, string>,
  set: Record<string, string> | undefined,
  packageDirs: string[],
  log: (line: string) => void,
): Promise<string[]> {
  const rootPath = join(base, 'package.json')
  const pkgPath = join(resolve(worktree, pkg), 'package.json')
  for (const path of [rootPath, pkgPath]) {
    if (!existsSync(path)) throw new Error(`no ${relative(worktree, path)} on the default branch`)
  }
  const root = await readManifest(rootPath)
  const target = pkgPath === rootPath ? root : await readManifest(pkgPath)
  for (const manifest of new Set([root, target]))
    alignToolPins(manifest, wantedPins(manifest, pins, set))
  // A workspace root takes no package it did not declare, nor what such a package leaves to its
  // server; PKG naming a workspace adds to that one.
  const addsNothing = target === root && isWorkspaceRoot(root)
  const takes = (name: string) => !addsNothing || declares(root, [name])
  const left = await leftToServer(base, packageDirs, takes)
  const undeclared = Object.entries(left).filter(
    ([name]) => !declares(root, [name]) && !declares(target, [name]),
  )
  for (const [name, spec] of undeclared) declare(target, name, spec)
  if (undeclared.length > 0) {
    const names = undeclared.map(([name, spec]) => `${name}@${spec}`).join(', ')
    log(`consumer check: declared as an upgrading server does (MIGRATING.md): ${names}`)
  }
  const overrides = isRecord(root['overrides']) ? { ...root['overrides'] } : {}
  for (const { manifest, tarball } of packed) {
    if (takes(manifest.name)) {
      declare(target, manifest.name, `file:${tarball}`)
    }
    // Bun reads overrides from the root only; they make a dependency between the packages resolve
    // to the tarball, not npm.
    overrides[manifest.name] = `file:${tarball}`
  }
  root['overrides'] = overrides
  await Bun.write(rootPath, `${JSON.stringify(root, null, 2)}\n`)
  if (target === root) return [rootPath]
  await Bun.write(pkgPath, `${JSON.stringify(target, null, 2)}\n`)
  return [rootPath, pkgPath]
}

/** Returns the exit code of the server's gate. Throws when it could not be run. */
async function gate(
  worktree: string,
  pkg: string,
  target: string,
  packed: Packed[],
  pins: Record<string, string>,
  set: Record<string, string> | undefined,
  options: RunOptions & { log: (line: string) => void; packageDirs: string[] },
): Promise<number> {
  const base = installRoot(worktree, pkg)
  const names = packed.map(({ manifest }) => manifest.name)
  if (resolve(worktree, pkg) === worktree) await refuseRootRun(worktree, names)
  const { packageDirs, log } = options
  const manifests = await useTarballs(worktree, base, pkg, packed, pins, set, packageDirs, log)
  const installed = await run(['bun', 'install'], base, options)
  if (installed !== 0) throw new Error(`bun install exited ${installed}`)
  // The edit must not turn the server's own format check red: format as that check does, with the
  // server's oxfmt, else with Bun's own formatter, which reads the same config.
  const oxfmt = join(base, 'node_modules/.bin/oxfmt')
  const formatter = existsSync(oxfmt) ? [oxfmt] : ['bun', 'fmt', '--no-script']
  // Both exit 2 when every path is ignored: a server that ignores its manifests has nothing to format.
  const formatted = await run(
    [...formatter, '--no-error-on-unmatched-pattern', ...manifests],
    base,
    options,
  )
  if (formatted !== 0) throw new Error(`formatting the edited manifests exited ${formatted}`)
  return run(['make', target], worktree, options)
}

/**
 * Refuses a target that runs nothing, such as a `.PHONY` name without a recipe: `make` exits 0 on
 * it, which reads as a green gate. A dry run lists what would run; the shell that does nothing keeps
 * it from running the recipe lines that call `$(MAKE)`, which `-n` alone does not skip. A target
 * `make` cannot read is left to the real run, which reports it. `$(shell)` returns nothing in this
 * dry run, so a recipe made only of what it returns is refused too.
 */
async function refuseEmptyTarget(worktree: string, target: string): Promise<void> {
  const child = Bun.spawn(['make', '-n', 'SHELL=/usr/bin/true', target], {
    cwd: worktree,
    env: childEnv(),
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'ignore',
  })
  const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
  // What is left without make's own messages is the recipe.
  const recipe = stdout.split('\n').filter((line) => line !== '' && !/^make(\[\d+\])?: /.test(line))
  if (code === 0 && recipe.length === 0) {
    throw new Error(`make ${target} runs nothing here: pass a TARGET that has a recipe`)
  }
}

/** Removes the worktree and the temporary directory; false when something of it is left. */
async function remove(repo: string, scratch: string, worktree: string): Promise<boolean> {
  // Fails when the worktree was never added; what counts is what is left afterwards.
  await git(repo, 'worktree', 'remove', '--force', worktree)
  await git(repo, 'worktree', 'prune')
  await rm(scratch, { recursive: true, force: true })
  // Again for an entry `remove` could not drop while its directory was still there.
  await git(repo, 'worktree', 'prune')
  const list = await git(repo, 'worktree', 'list', '--porcelain')
  return list.code === 0 && !list.output.split('\n').includes(`worktree ${worktree}`)
}

async function check(
  name: string,
  pkg: string,
  target: string,
  options: Required<Omit<Options, 'signals'>> & { signal: AbortSignal },
): Promise<number> {
  const { sources, packageDirs, log, signal } = options
  const repo = serverRepo(sources, name)
  if (!insideRoot(repo, pkg)) throw new Error(`PKG must be a directory inside the repo: "${pkg}"`)
  const tip = await defaultTip(repo)
  // Resolved, as git records it: the temporary directory is behind a symlink on macOS.
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'consumer-check-')))
  // Named like the repo, for a tool that reads the name of its directory.
  const worktree = join(scratch, name)
  let code = 1
  let reason = ''
  let removed = false
  try {
    log(`consumer check: ${name} at ${tip.ref} ${tip.sha.slice(0, 9)}, in ${worktree}`)
    const added = await git(repo, 'worktree', 'add', '--detach', worktree, tip.sha)
    if (added.code !== 0) throw new Error(`git worktree add failed: ${added.output}`)
    await refuseEmptyTarget(worktree, target)
    const versions = await pinnedVersions(worktree, pkg)
    const packed = await Array.fromAsync(packPackages(packageDirs, scratch, versions))
    signal.throwIfAborted()
    const pins = await basePins(packageDirs)
    const set = await effectSet(packageDirs, pins)
    code = await gate(worktree, pkg, target, packed, pins, set, options)
    if (code !== 0) reason = `make ${target} exited ${code}`
  } catch (error) {
    reason = error instanceof Error ? error.message : String(error)
  } finally {
    removed = await remove(repo, scratch, worktree)
  }
  if (signal.aborted) {
    const received = SIGNALS.find((candidate) => candidate === signal.reason) ?? 'SIGTERM'
    reason = `stopped by ${received}`
    code = 128 + constants.signals[received]
  }
  const verdict = reason === '' ? 'pass' : `fail (${reason})`
  const left = removed
    ? 'scratch worktree removed'
    : `scratch worktree NOT removed, see git -C ${repo} worktree list`
  log(`consumer check: ${verdict}; ${left}`)
  return removed ? code : code || 1
}

/** `argv` is the server's name and, optionally, the package directory and the make target. */
export async function main(argv: string[], options: Options = {}): Promise<number> {
  const [name = '', pkg = '', target = ''] = argv
  const log = options.log ?? console.log
  const controller = new AbortController()
  const detach = onSignals(controller, options.signals ?? process)
  try {
    return await check(name, pkg || '.', target || 'check', {
      sources: options.sources ?? join(homedir(), 'SourceRoot'),
      packageDirs:
        options.packageDirs ?? (await directories(resolve(import.meta.dir, '..', 'packages'))),
      log,
      output: options.output ?? 'inherit',
      graceMs: options.graceMs ?? 10_000,
      signal: controller.signal,
    })
  } catch (error) {
    // A refusal, before anything was created.
    log(`consumer check: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  } finally {
    detach()
  }
}

if (import.meta.main) {
  process.exit(await main(Bun.argv.slice(2)))
}
