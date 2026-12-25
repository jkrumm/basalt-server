#!/usr/bin/env bun
/**
 * The `basalt-release` bin. It works on the repository of the working directory: its root, its tags and the changie
 * in its node_modules. It installs nothing: a caller runs the repo's frozen install first.
 */
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { git } from './git.ts'
import { main as plan } from './release-plan.ts'

const USAGE = `usage: basalt-release plan <package> [--sha <commit>] [--json]
       basalt-release plan <package> --sha <commit> --require <version> [--notes-out <file>] [--name-out <file>]
       basalt-release dry <package>
       basalt-release release <package> [--check-workflow <file>] [--after-publish <command>]

plan     the version HEAD (or --sha) would release, its commits and notes; --require exits 1 unless it is that version
dry      the plan of origin/master
release  dry, one confirmation, release.yml, publish.yml, then the wait for npm
         --check-workflow  the workflow that has to be green on the commit (default check.yml)
         --after-publish   a shell command, run in the repository root with the version as its last argument`

const SETTINGS = {
  'check-workflow': { type: 'string', default: 'check.yml' },
  'after-publish': { type: 'string', default: '' },
} as const

async function dispatch(argv: string[], cwd: string): Promise<number> {
  const [verb, ...rest] = argv
  if (verb === '--help' || verb === '-h') {
    console.log(USAGE)
    return 0
  }
  if (verb !== 'plan' && verb !== 'dry' && verb !== 'release') {
    console.error(USAGE)
    return 2
  }
  const root = git(cwd, ['rev-parse', '--show-toplevel']).trim()
  if (verb === 'plan') return plan(rest, root)

  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: verb === 'release' ? SETTINGS : {},
  })
  const [name] = positionals
  if (!name) {
    console.error('release: PKG is required, there is no default: make release PKG=<package>')
    return 2
  }
  const settings: Record<string, string | undefined> = values
  const child = Bun.spawn(
    [
      'bash',
      join(import.meta.dir, 'release.sh'),
      verb,
      name,
      settings['check-workflow'] ?? '',
      settings['after-publish'] ?? '',
    ],
    { cwd: root, stdio: ['inherit', 'inherit', 'inherit'] },
  )
  return child.exited
}

/** An argument `parseArgs` refuses is a usage error, as a missing one is. */
function isUsageError(error: unknown): boolean {
  return (
    error instanceof Error && 'code' in error && String(error.code).startsWith('ERR_PARSE_ARGS')
  )
}

/** The command line: returns the exit code, with an error printed as its message. */
export async function main(argv: string[], cwd: string): Promise<number> {
  try {
    return await dispatch(argv, cwd)
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    return isUsageError(error) ? 2 : 1
  }
}

if (import.meta.main) process.exit(await main(Bun.argv.slice(2), process.cwd()))
