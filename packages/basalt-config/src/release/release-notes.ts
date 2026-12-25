/**
 * The notes of one release, from changie fragments and nothing else. A release commits nothing back, so a
 * package's notes are the fragments and the lead added since its last tag, batched in a scratch directory that
 * holds only those. The tree is not changed and no fragment is consumed.
 *
 * Fragments are `.changes/unreleased/*.yaml` with a `project`; a package's lead is `<package>.lead.md` there.
 * A lead may open with `# <title>`: it names the release, so it goes onto the version heading instead of into
 * the lead text, and `releaseName` reads it back for the GitHub release.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { git, lines } from './git.ts'

const UNRELEASED = '.changes/unreleased'
/** The changie that the releasing repo's package.json pins, run with this Bun. */
const CHANGIE = 'node_modules/changie/npm/changie.js'

export type Pending = { fragments: string[]; lead: string | null }

/** One fragment's YAML; a parse error names the file, which Bun's own message does not. */
export function parseFragment(path: string, text: string): unknown {
  try {
    return Bun.YAML.parse(text)
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error)
    throw new Error(`${path} is not valid YAML: ${why}`, { cause: error })
  }
}

function projectOf(path: string, text: string): unknown {
  const parsed = parseFragment(path, text)
  return typeof parsed === 'object' && parsed !== null && 'project' in parsed
    ? parsed.project
    : undefined
}

/** The package's fragments and lead that `sha` holds and the release at `since` did not. */
export function pending(repo: string, name: string, sha: string, since: string | null): Pending {
  const changed = (filter: string): string[] =>
    lines(
      since === null
        ? git(repo, ['ls-tree', '--name-only', sha, `${UNRELEASED}/`])
        : git(repo, [
            'diff',
            '--no-renames',
            '--name-only',
            `--diff-filter=${filter}`,
            since,
            sha,
            '--',
            UNRELEASED,
          ]),
    )
  const leadPath = `${UNRELEASED}/${name}.lead.md`
  return {
    fragments: changed('A').filter(
      (path) =>
        path.endsWith('.yaml') && projectOf(path, git(repo, ['show', `${sha}:${path}`])) === name,
    ),
    // A lead is rewritten in place for the next release, so a changed one counts too.
    lead: changed('AM').includes(leadPath) ? leadPath : null,
  }
}

/** A lead's optional `# <title>` first line, kept apart from the text changie prints under the heading. */
function splitLead(lead: string): { title: string | null; text: string } {
  const titled = /^# (.+)\r?\n?/.exec(lead)
  if (titled === null) return { title: null, text: lead.trim() }
  return { title: titled[1]?.trim() ?? null, text: lead.slice(titled[0].length).trim() }
}

/** The first line, the version heading, with the release's title after the day. */
function withTitle(notes: string, title: string): string {
  const [heading = '', ...rest] = notes.split('\n')
  return [`${heading.trimEnd()} — ${title}`, ...rest].join('\n')
}

/** The release text: changie's batch of exactly these fragments, under the version heading. */
export function renderNotes(
  repo: string,
  name: string,
  sha: string,
  version: string,
  { fragments, lead }: Pending,
): string {
  const changie = join(repo, CHANGIE)
  if (!existsSync(changie)) throw new Error(`no ${CHANGIE} in ${repo}: run bun install first`)
  const scratch = mkdtempSync(join(tmpdir(), 'release-notes-'))
  try {
    mkdirSync(join(scratch, UNRELEASED), { recursive: true })
    for (const path of ['.changie.yaml', ...fragments]) {
      writeFileSync(join(scratch, path), git(repo, ['show', `${sha}:${path}`]))
    }
    // changie resolves --header-path inside the unreleased directory; the title line must not reach it.
    const header: string[] = []
    let title: string | null = null
    if (lead !== null) {
      const split = splitLead(git(repo, ['show', `${sha}:${lead}`]))
      title = split.title
      writeFileSync(join(scratch, lead), split.text === '' ? '' : `${split.text}\n`)
      if (split.text !== '') header.push('--header-path', lead.slice(UNRELEASED.length + 1))
    }
    const env = { ...process.env }
    delete env['CHANGIE_CONFIG_PATH']
    const done = Bun.spawnSync(
      [process.execPath, changie, 'batch', version, '--project', name, ...header, '--dry-run'],
      { cwd: scratch, env, stderr: 'pipe' },
    )
    if (done.exitCode !== 0) {
      throw new Error(`changie batch ${version} failed: ${done.stderr.toString().trim()}`)
    }
    // changie leaves two blank lines under a lead that ends in a newline.
    const notes = done.stdout
      .toString()
      .replace(/\n{3,}/g, '\n\n')
      .trim()
    return `${title === null ? notes : withTitle(notes, title)}\n`
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/** The release's name: the version heading's version and title as `v<version> — <title>`, or the bare version. */
export function releaseName(notes: string): string {
  const heading = notes.split('\n', 1)[0] ?? ''
  const match = /^## (\S+) - \d{4}-\d{2}-\d{2}(?: — (.+))?$/.exec(heading)
  if (match === null) throw new Error(`no version heading to name the release by: ${heading}`)
  const [, version = '', title] = match
  return title === undefined ? `v${version}` : `v${version} — ${title}`
}
