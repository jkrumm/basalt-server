#!/usr/bin/env bun
/**
 * The `basalt-changed` bin: runs, or selects for CI, only the parts a change reads. It reads `basalt-changed.json` at
 * the root of the working directory's repository. Every doubt runs or selects the part.
 */
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'

import { git } from '../release/git.ts'

import {
  type Config,
  findProof,
  type Job,
  matcher,
  parseConfig,
  type Part,
  type Proof,
  type Run,
} from './select.ts'

const USAGE = `usage: basalt-changed run <part> [--stamp-extra <text>]... -- <command...>
       basalt-changed base <part> --workflow <file> [--job <name>]
       basalt-changed select --workflow <file>
       basalt-changed select --paths

run     run the command only when the branch or the working tree changes a file the part reads, and not twice on the
        same content; with CI or BASALT_CHANGED_ALL set it always runs
base    print the newest commit that proves the part's job, or nothing
select  print <part>=true|false for every part, for $GITHUB_OUTPUT; --paths takes the changed files on stdin

--config <file>  the parts, relative to the repository root (default basalt-changed.json)`

const CONFIG = 'basalt-changed.json'
const STAMP_DAYS = 7
const PAGE = 100

/** One GET of the GitHub API, the path below the API's root. */
export type Api = (path: string) => Promise<unknown>

export interface Io {
  cwd: string
  env: Record<string, string | undefined>
  api?: Api
  /** stands in for stdin */
  stdin?: string
}

function githubApi(env: Io['env']): Api {
  const token = env['GH_TOKEN'] || env['GITHUB_TOKEN']
  if (!token) throw new Error('GH_TOKEN is not set')
  const root = env['GITHUB_API_URL'] || 'https://api.github.com'
  return async (path) => {
    const response = await fetch(`${root}/${path}`, {
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${path}`)
    return response.json()
  }
}

const paths = (root: string, args: string[]): string[] =>
  git(root, args).split('\0').filter(Boolean)

interface Repo {
  root: string
  config: Config
  /** paths that count for every part, beside the config's `always` */
  own: string[]
}

function load(cwd: string, file: string): Repo {
  const root = git(cwd, ['rev-parse', '--show-toplevel']).trim()
  const path = resolve(root, file)
  return { root, config: parseConfig(readFileSync(path, 'utf8')), own: [relative(root, path)] }
}

function partOf(config: Config, name: string): Part {
  const part = config.parts.get(name)
  if (part === undefined) throw new Error(`unknown part '${name}'`)
  if (typeof part === 'string') throw new Error(`part '${name}': ${part}`)
  return part
}

const matcherOf = (repo: Repo, part: Part) =>
  matcher(part, [...repo.config.always, ...repo.own.map(escapeGlob)])

const escapeGlob = (path: string): string => path.replace(/[*?[\\]/g, '\\$&')

/** The content of every file the part reads, as one name. Throws where the content cannot be named. */
function stampPath(repo: Repo, name: string, seed: string[]): string {
  const { root } = repo
  const reads = matcherOf(repo, partOf(repo.config, name))
  const listed = [
    ...new Set(paths(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])),
  ]
    .filter(reads)
    .toSorted()
  const files: string[] = []
  const lines = listed.map((file) => {
    const path = join(root, file)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) return `${file} gone`
    // a submodule or a nested repository: its content is not listed
    if (stat.isDirectory() || file.includes('\n'))
      throw new Error(`cannot name the content of ${file}`)
    if (!stat.isSymbolicLink()) {
      files.push(file)
      return `${file}${stat.mode & 0o111 ? ' x' : ''}`
    }
    if (statSync(path, { throwIfNoEntry: false })?.isFile()) files.push(file)
    return `${file} link ${readlinkSync(path)}`
  })
  const blobs =
    files.length > 0 ? git(root, ['hash-object', '--stdin-paths'], undefined, files.join('\n')) : ''
  const key = git(
    root,
    ['hash-object', '--stdin'],
    undefined,
    JSON.stringify([name, seed, lines, blobs]),
  ).trim()
  const common = git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim()
  return join(common, 'basalt-proven', `${name}.${key}`)
}

const fresh = (stamp: string): boolean =>
  (statSync(stamp, { throwIfNoEntry: false })?.mtimeMs ?? 0) > Date.now() - STAMP_DAYS * 86_400_000

function leaveStamp(stamp: string): void {
  const dir = join(stamp, '..')
  mkdirSync(dir, { recursive: true })
  writeFileSync(stamp, '')
  for (const file of readdirSync(dir)) {
    const old = join(dir, file)
    if (!fresh(old)) rmSync(old, { force: true })
  }
}

function defaultBranch(root: string): string {
  try {
    return git(root, ['symbolic-ref', 'refs/remotes/origin/HEAD']).trim()
  } catch {
    // a clone that never set origin/HEAD: the one of the two usual names that is there
    const found = git(root, [
      'for-each-ref',
      '--format=%(refname)',
      'refs/remotes/origin/main',
      'refs/remotes/origin/master',
    ])
      .split('\n')
      .filter(Boolean)
    if (found.length !== 1) throw new Error("origin's default branch is unknown")
    return found[0] as string
  }
}

/** The files the branch and the working tree change since the merge base with origin's default branch. */
function branchChanges(root: string): string[] {
  const base = git(root, ['merge-base', defaultBranch(root), 'HEAD']).trim()
  // --no-renames: a file moved out of a part still counts for it
  return [
    ...paths(root, ['diff', '-z', '--name-only', '--no-renames', base]),
    ...paths(root, ['ls-files', '-z', '--others', '--exclude-standard']),
  ]
}

function command(argv: string[], io: Io): number {
  const run = Bun.spawnSync(argv, {
    cwd: io.cwd,
    env: io.env,
    stdio: ['inherit', 'inherit', 'inherit'],
  })
  return run.exitCode ?? 1
}

/** Runs the command; green on content that did not change meanwhile leaves the stamp. */
function proveByRunning(argv: string[], io: Io, stamp: () => string): number {
  const attempt = (): string | null => {
    try {
      return stamp()
    } catch (error) {
      console.error(`basalt-changed: no stamp: ${String(error)}`)
      return null
    }
  }
  const before = attempt()
  const code = command(argv, io)
  if (code === 0 && before !== null && attempt() === before) {
    try {
      leaveStamp(before)
    } catch (error) {
      console.error(`basalt-changed: no stamp: ${String(error)}`)
    }
  }
  return code
}

function run(name: string, argv: string[], extra: string[], file: string, io: Io): number {
  let repo: Repo
  try {
    repo = load(io.cwd, file)
  } catch (error) {
    console.error(`basalt-changed: ${String(error)}; running ${name}`)
    return command(argv, io)
  }
  if (!repo.config.parts.has(name)) {
    console.error(`basalt-changed: unknown part '${name}'`)
    return 2
  }
  const stamp = () =>
    stampPath(repo, name, [relative(repo.root, resolve(io.cwd)), ...argv, '--', ...extra])
  try {
    if (!io.env['CI'] && !io.env['BASALT_CHANGED_ALL']) {
      const reads = matcherOf(repo, partOf(repo.config, name))
      if (!branchChanges(repo.root).some(reads)) {
        console.log(`${name}: skipped, no change since origin's default branch in what it reads`)
        return 0
      }
      const proven = stamp()
      if (fresh(proven)) {
        console.log(`${name}: skipped, green on this content before`)
        return 0
      }
    }
  } catch (error) {
    console.error(`basalt-changed: ${String(error)}; running ${name}`)
  }
  return proveByRunning(argv, io, stamp)
}

/** Every page of a list of the API. */
async function pages<T>(api: Api, path: string, key: string): Promise<T[]> {
  const all: T[] = []
  for (let page = 1; ; page++) {
    const body = (await api(`${path}&per_page=${PAGE}&page=${page}`)) as Record<
      string,
      unknown
    > | null
    const items = body?.[key]
    if (!Array.isArray(items)) throw new Error(`no ${key} in the answer for ${path}`)
    all.push(...(items as T[]))
    if (items.length < PAGE) return all
  }
}

/** A lookup of the proof of a job, sharing the API's answers between the parts. */
function prover(root: string, workflow: string, io: Io): (job: string) => Promise<Proof | null> {
  const repository = io.env['GITHUB_REPOSITORY']
  const jobs = new Map<number, Promise<Job[]>>()
  let listed: Promise<Run[]> | undefined
  let api: Api
  let trees: Map<string, string> | undefined
  const history = (): Map<string, string> =>
    // oldest first, so that the newest commit of a tree is the one kept
    new Map(
      git(root, ['log', '--reverse', '--topo-order', '--format=%T %H', 'HEAD'])
        .split('\n')
        .filter(Boolean)
        .map((line) => line.split(' ') as [tree: string, sha: string]),
    )
  return async (job) => {
    if (!repository) throw new Error('GITHUB_REPOSITORY is not set')
    api ??= io.api ?? githubApi(io.env)
    const actions = `repos/${repository}/actions`
    listed ??= Promise.all(
      ['push', 'pull_request'].map(async (event) => {
        // the newest page only: a proof further back than 100 runs is not worth its requests
        const path = `${actions}/workflows/${encodeURIComponent(workflow)}/runs?event=${event}&per_page=${PAGE}`
        const body = (await api(path)) as { workflow_runs?: unknown } | null
        if (!Array.isArray(body?.workflow_runs))
          throw new Error(`no workflow_runs in the answer for ${path}`)
        return body.workflow_runs as Run[]
      }),
    ).then((found) => found.flat().toSorted((a, b) => b.id - a.id))
    return findProof(job, {
      repository,
      headTree: git(root, ['rev-parse', 'HEAD^{tree}']).trim(),
      runs: await listed,
      jobsOf: (id) => {
        const found =
          jobs.get(id) ?? pages<Job>(api, `${actions}/runs/${id}/jobs?filter=latest`, 'jobs')
        jobs.set(id, found)
        return found
      },
      isAncestor: (sha) => {
        try {
          git(root, ['merge-base', '--is-ancestor', sha, 'HEAD'])
          return true
        } catch {
          return false
        }
      },
      ancestorWithTree: (tree) => (trees ??= history()).get(tree),
    })
  }
}

async function base(
  name: string,
  workflow: string,
  job: string | undefined,
  file: string,
  io: Io,
): Promise<number> {
  try {
    const root = git(io.cwd, ['rev-parse', '--show-toplevel']).trim()
    const wanted = job ?? partOf(load(io.cwd, file).config, name).job ?? name
    const proof = await prover(root, workflow, io)(wanted)
    if (proof) console.log(proof.sha)
    else console.error(`basalt-changed: no proven base for ${wanted}`)
  } catch (error) {
    console.error(`basalt-changed: ${String(error)}`)
  }
  return 0
}

/** Why a part is selected or not; a part it cannot judge is selected. */
async function judge(
  repo: Repo,
  name: string,
  changed: (part: Part) => Promise<string[] | 'proven'>,
): Promise<[selected: boolean, reason: string]> {
  try {
    const part = partOf(repo.config, name)
    const files = await changed(part)
    if (files === 'proven') return [false, 'this tree is proven']
    if (files.length === 0) return [true, 'the list of changed files is empty']
    const hit = files.find(matcherOf(repo, part))
    return hit === undefined
      ? [false, 'it reads none of the changed files']
      : [true, `${hit} changed`]
  } catch (error) {
    return [true, String(error)]
  }
}

async function select(workflow: string | null, file: string, io: Io): Promise<number> {
  let repo: Repo
  try {
    repo = load(io.cwd, file)
  } catch (error) {
    // no part can be named: fail, so that the caller's jobs run on a failed select
    console.error(`basalt-changed: ${String(error)}`)
    return 1
  }
  let changed: (name: string, part: Part) => Promise<string[] | 'proven'>
  if (workflow === null) {
    const list = (io.stdin ?? (await Bun.stdin.text())).split(/\r?\n/).filter(Boolean)
    changed = async () => list
  } else {
    repo.own.push(`.github/workflows/${workflow}`)
    const prove = prover(repo.root, workflow, io)
    changed = async (name, part) => {
      const proof = await prove(part.job ?? name)
      if (!proof) throw new Error('no proven base')
      if (proof.sameTree) return 'proven'
      return paths(repo.root, [
        'diff',
        '-z',
        '--name-only',
        '--no-renames',
        proof.sha,
        'HEAD',
        '--',
      ])
    }
  }
  for (const name of repo.config.parts.keys()) {
    const [selected, reason] = await judge(repo, name, (part) => changed(name, part))
    console.error(`basalt-changed: ${name}=${selected}: ${reason}`)
    console.log(`${name}=${selected}`)
  }
  return 0
}

const OPTIONS = {
  config: { type: 'string', default: CONFIG },
  workflow: { type: 'string' },
  job: { type: 'string' },
  paths: { type: 'boolean' },
  'stamp-extra': { type: 'string', multiple: true },
  help: { type: 'boolean', short: 'h' },
} as const

export async function main(argv: string[], io: Io): Promise<number> {
  const split = argv.indexOf('--')
  const [head, tail] = split === -1 ? [argv, []] : [argv.slice(0, split), argv.slice(split + 1)]
  let parsed
  try {
    parsed = parseArgs({ args: head, allowPositionals: true, options: OPTIONS })
  } catch (error) {
    console.error(`basalt-changed: ${String(error)}\n${USAGE}`)
    return 2
  }
  const { values, positionals } = parsed
  const [verb, name] = positionals
  if (values.help) {
    console.log(USAGE)
    return 0
  }
  if (verb === 'run' && name && tail.length > 0)
    return run(name, tail, values['stamp-extra'] ?? [], values.config, io)
  if (verb === 'base' && name && values.workflow)
    return base(name, values.workflow, values.job, values.config, io)
  if (verb === 'select' && Boolean(values.workflow) !== Boolean(values.paths))
    return select(values.workflow ?? null, values.config, io)
  console.error(USAGE)
  return 2
}

if (import.meta.main)
  process.exit(await main(process.argv.slice(2), { cwd: process.cwd(), env: process.env }))
