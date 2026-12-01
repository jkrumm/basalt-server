/**
 * The notes of one release, from changie fragments and nothing else. A release commits nothing back, so a
 * package's notes are the fragments and the lead added since its last tag, batched in a scratch directory that
 * holds only those. The tree is not changed and no fragment is consumed.
 *
 * Fragments are `.changes/unreleased/*.yaml` with a `project`; a package's lead is `<package>.lead.md` there.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { git, lines } from './git.ts'

const UNRELEASED = '.changes/unreleased'
/** The changie that package.json pins, run with this Bun. */
const CHANGIE = resolve(import.meta.dir, '..', 'node_modules', 'changie', 'npm', 'changie.js')

export type Pending = { fragments: string[]; lead: string | null }

function projectOf(fragment: string): unknown {
  const parsed: unknown = Bun.YAML.parse(fragment)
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
      (path) => path.endsWith('.yaml') && projectOf(git(repo, ['show', `${sha}:${path}`])) === name,
    ),
    // A lead is rewritten in place for the next release, so a changed one counts too.
    lead: changed('AM').includes(leadPath) ? leadPath : null,
  }
}

/** The release text: changie's batch of exactly these fragments, under the version heading. */
export function renderNotes(
  repo: string,
  name: string,
  sha: string,
  version: string,
  { fragments, lead }: Pending,
): string {
  const scratch = mkdtempSync(join(tmpdir(), 'release-notes-'))
  try {
    mkdirSync(join(scratch, UNRELEASED), { recursive: true })
    for (const path of ['.changie.yaml', ...fragments, ...(lead === null ? [] : [lead])]) {
      writeFileSync(join(scratch, path), git(repo, ['show', `${sha}:${path}`]))
    }
    const header = lead === null ? [] : ['--header-path', lead.slice(UNRELEASED.length + 1)]
    const env = { ...process.env }
    delete env['CHANGIE_CONFIG_PATH']
    const done = Bun.spawnSync(
      [process.execPath, CHANGIE, 'batch', version, '--project', name, ...header, '--dry-run'],
      { cwd: scratch, env, stderr: 'pipe' },
    )
    if (done.exitCode !== 0) {
      throw new Error(`changie batch ${version} failed: ${done.stderr.toString().trim()}`)
    }
    // changie leaves two blank lines under a lead that ends in a newline.
    return `${done.stdout
      .toString()
      .replace(/\n{3,}/g, '\n\n')
      .trim()}\n`
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
