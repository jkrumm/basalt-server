/**
 * The release rule. A version line per package, tagged `<package>@<version>`: a package's next version comes from
 * the conventional commits that touch its directory since its last tag (breaking: major, or minor while the major
 * is 0; feat: minor; fix, perf or revert: patch), and its first release is 1.0.0, or the `firstVersion` its manifest
 * names (an exact x.y.z). A package marked `private` is not
 * released. The same code previews on a developer's machine and decides in the release workflow.
 *
 * It is the `plan` verb of `basalt-release` (cli.ts has the usage). With `--require` it exits 1 unless exactly
 * that version is due and may be released.
 */
import { writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { git, gitOrNull, lines } from './git.ts'
import { pending, releaseName, renderNotes } from './release-notes.ts'

export type Bump = 'first' | 'major' | 'minor' | 'patch'

export type Plan = { name: string; sha: string; previous: string | null } & (
  | { due: false; why: string }
  | {
      due: true
      version: string
      bump: Bump
      commits: string[]
      notes: string
      /** Why a real release is not cut. A preview says it and continues. */
      refusal: string | null
    }
)

const FIRST_VERSION = '1.0.0'

const RANK = { major: 3, minor: 2, patch: 1 } as const
type Level = keyof typeof RANK

/** What one commit asks for, from its conventional header and footers. */
export function levelOf(message: string): Level | null {
  const subject = message.split('\n', 1)[0] ?? ''
  if (subject.startsWith('Revert "')) return 'patch'
  const header = /^(\w+)(\([^)]*\))?(!)?:/.exec(subject)
  if (header === null) return null
  if (header[3] === '!' || /^BREAKING[ -]CHANGE: /m.test(message)) return 'major'
  if (header[1] === 'feat') return 'minor'
  return ['fix', 'perf', 'revert'].includes(header[1] ?? '') ? 'patch' : null
}

export function nextVersion(previous: string, level: Level): string {
  const [major = 0, minor = 0, patch = 0] = previous.split('.').map(Number)
  if (level === 'major' && major > 0) return `${major + 1}.0.0`
  if (level !== 'patch') return `${major}.${minor + 1}.0`
  return `${major}.${minor}.${patch + 1}`
}

/** The version a package's first release takes: the manifest's `firstVersion`, else 1.0.0. */
function firstVersionOf(manifest: object): string {
  if (!('firstVersion' in manifest)) return FIRST_VERSION
  const version = manifest.firstVersion
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`firstVersion must be an exact x.y.z version, not ${JSON.stringify(version)}`)
  }
  return version
}

/** The package's directory under `packages/`, its manifest's privacy and first version, as `sha` holds them. */
function findPackage(
  repo: string,
  name: string,
  sha: string,
): { dir: string; private: boolean; firstVersion: string } {
  const names: string[] = []
  for (const dir of lines(git(repo, ['ls-tree', '-d', '--name-only', sha, 'packages/']))) {
    const manifest: unknown = JSON.parse(git(repo, ['show', `${sha}:${dir}/package.json`]))
    if (typeof manifest !== 'object' || manifest === null || !('name' in manifest)) continue
    names.push(String(manifest.name))
    if (manifest.name === name) {
      return {
        dir,
        private: 'private' in manifest && manifest.private === true,
        firstVersion: firstVersionOf(manifest),
      }
    }
  }
  throw new Error(`no package "${name}" under packages/: it is one of ${names.join(', ')}`)
}

/** The highest released version whose tag `sha` contains. */
function lastVersion(repo: string, name: string, sha: string): string | null {
  const versions = lines(git(repo, ['tag', '--list', `${name}@*`, '--merged', sha]))
    .map((tag) => tag.slice(name.length + 1))
    .filter((version) => /^\d+\.\d+\.\d+$/.test(version))
  return versions.toSorted((a, b) => Bun.semver.order(a, b)).at(-1) ?? null
}

/** The manifest's toolPins at `rev` as text; a manifest or a field that is absent there reads as null. */
function toolPinsAt(repo: string, rev: string, manifest: string): string {
  const shown = gitOrNull(repo, ['show', `${rev}:${manifest}`])
  if (shown === null) return 'null'
  const parsed: { toolPins?: unknown } = JSON.parse(shown)
  return JSON.stringify(parsed.toolPins ?? null)
}

/** A commit that moves a tool pin is a patch whatever its type: consumers compare their tools with the pins. */
function movesToolPins(repo: string, hash: string, manifest: string): boolean {
  return toolPinsAt(repo, hash, manifest) !== toolPinsAt(repo, `${hash}^`, manifest)
}

function refusalFor(name: string, bump: Bump, fragments: number, lead: boolean): string | null {
  if (fragments === 0) {
    return `no fragment for ${name} since its last release: write one (bunx changie new --projects ${name})`
  }
  const leadFile = `.changes/unreleased/${name}.lead.md`
  if (bump === 'patch') {
    return lead ? `a patch has no lead, and ${leadFile} was written for this release` : null
  }
  return lead
    ? null
    : `a ${bump === 'first' ? 'first' : bump} release opens with a lead: write ${leadFile}`
}

export function plan(repo: string, name: string, ref = 'HEAD'): Plan {
  const sha = git(repo, ['rev-parse', '--verify', `${ref}^{commit}`]).trim()
  const found = findPackage(repo, name, sha)
  const previous = lastVersion(repo, name, sha)
  const base = { name, sha, previous }
  if (found.private) {
    return { ...base, due: false, why: `${found.dir}/package.json is private` }
  }

  const since = previous === null ? null : `${name}@${previous}`
  const log = git(repo, [
    'log',
    // NUL is the one byte a commit message cannot hold, so it separates the hash from the body too.
    '--format=%x00%h%x00%B',
    since === null ? sha : `${since}..${sha}`,
    '--',
    found.dir,
    // What no user receives. Only the package's own test directory: one deeper may ship, as a template's does.
    `:(exclude,glob)${found.dir}/**/*.test.ts`,
    `:(exclude,glob)${found.dir}/**/*.test.tsx`,
    `:(exclude)${found.dir}/test`,
    `:(exclude)${found.dir}/tests`,
  ])
  const commits: string[] = []
  let level: Level | null = null
  // Read in pairs after the empty field before the first NUL: an empty message is a field too.
  const fields = log.split('\0')
  for (let at = 1; at < fields.length; at += 2) {
    const hash = fields[at] ?? ''
    const message = fields[at + 1] ?? ''
    const asked =
      levelOf(message) ?? (movesToolPins(repo, hash, `${found.dir}/package.json`) ? 'patch' : null)
    if (asked === null) continue
    commits.push(`${hash} ${message.split('\n', 1)[0] ?? ''}`)
    if (level === null || RANK[asked] > RANK[level]) level = asked
  }
  if (level === null) {
    const from = since ?? 'the first commit'
    return {
      ...base,
      due: false,
      why: `no feat, fix, perf, revert or toolPins move on ${found.dir} since ${from}`,
    }
  }

  const bump: Bump = previous === null ? 'first' : level
  const version = previous === null ? found.firstVersion : nextVersion(previous, level)
  const waiting = pending(repo, name, sha, since)
  const refusal = refusalFor(name, bump, waiting.fragments.length, waiting.lead !== null)
  const notes = waiting.fragments.length === 0 ? '' : renderNotes(repo, name, sha, version, waiting)
  return { ...base, due: true, version, bump, commits, notes, refusal }
}

export function report(result: Plan): string {
  const head = [
    `package:  ${result.name}`,
    `commit:   ${result.sha.slice(0, 10)}`,
    `previous: ${result.previous === null ? 'no tag yet' : `${result.name}@${result.previous}`}`,
  ]
  if (!result.due) return [...head, `no release is due: ${result.why}`].join('\n')
  const why =
    result.bump === 'first' ? 'first release' : `${result.bump}, the highest the commits ask for`
  return [
    ...head,
    `next:     ${result.version}`,
    `bump:     ${why}`,
    ...result.commits.map((commit) => `  ${commit}`),
    ...(result.refusal === null ? [] : [`REFUSED:  ${result.refusal}`]),
    '',
    result.notes.trimEnd(),
  ].join('\n')
}

export function main(argv: string[], repo: string): number {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      sha: { type: 'string' },
      json: { type: 'boolean' },
      require: { type: 'string' },
      'notes-out': { type: 'string' },
      'name-out': { type: 'string' },
    },
  })
  const [name] = positionals
  if (!name) {
    console.error('usage: basalt-release plan <package> [--sha <commit>] [--json]')
    return 2
  }
  const result = plan(repo, name, values.sha)
  console.log(values.json === true ? JSON.stringify(result) : report(result))
  if (values.require === undefined) return 0
  if (!result.due || result.version !== values.require || result.refusal !== null) {
    console.error(
      `release of ${name}@${values.require} refused: that version is not releasable here`,
    )
    return 1
  }
  if (values['notes-out'] !== undefined) writeFileSync(values['notes-out'], result.notes)
  if (values['name-out'] !== undefined)
    writeFileSync(values['name-out'], `${releaseName(result.notes)}\n`)
  return 0
}
