import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { type Api, main } from '../src/changed/cli.ts'
import { findProof, matcher, parseConfig, toRegExp } from '../src/changed/select.ts'

const root = await mkdtemp(join(tmpdir(), 'basalt-changed-'))
afterAll(() => rm(root, { recursive: true, force: true }))

let out: string[] = []
let err: string[] = []
const spies: { mockRestore(): void }[] = []
beforeEach(() => {
  out = []
  err = []
  spies.push(
    spyOn(console, 'log').mockImplementation((line: string) => void out.push(line)),
    spyOn(console, 'error').mockImplementation((line: string) => void err.push(line)),
  )
})
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
})

const GIT_ENV = {
  PATH: process.env['PATH'],
  HOME: root,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
}

function git(cwd: string, ...args: string[]): string {
  const run = Bun.spawnSync(['git', ...args], { cwd, env: GIT_ENV, stderr: 'pipe' })
  if (run.exitCode !== 0) throw new Error(run.stderr.toString())
  return run.stdout.toString().trim()
}

async function put(dir: string, file: string, text = file): Promise<void> {
  await mkdir(dirname(join(dir, file)), { recursive: true })
  await writeFile(join(dir, file), `${text}\n`)
}

function commit(dir: string): string {
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', 'c', '--allow-empty')
  return git(dir, 'rev-parse', 'HEAD')
}

const tree = (dir: string, sha = 'HEAD'): string => git(dir, 'rev-parse', `${sha}^{tree}`)

const CONFIG = {
  always: ['toolchain.txt'],
  parts: {
    app: { ignore: ['docs/', '*.md', '!docs/cli.md', 'docs/cli.md.bak'] },
    core: { reads: ['core/', 'arms/*/arm*.toml'], job: 'test core' },
  },
}

async function repo(config: unknown = CONFIG): Promise<string> {
  const dir = await mkdtemp(join(root, 'repo-'))
  git(dir, 'init', '-q', '-b', 'master')
  await put(dir, 'basalt-changed.json', JSON.stringify(config))
  await put(dir, 'core/a.rs')
  commit(dir)
  git(dir, 'update-ref', 'refs/remotes/origin/master', 'HEAD')
  return dir
}

async function cli(
  cwd: string,
  argv: string[],
  io: { env?: Record<string, string>; api?: Api; stdin?: string } = {},
) {
  out = []
  err = []
  return main(argv, { cwd, ...io, env: { ...GIT_ENV, GITHUB_REPOSITORY: 'o/r', ...io.env } })
}

describe('patterns match as bash does', () => {
  test.each([
    ['core/', 'core/deep/a.rs', true],
    ['core/', 'core', false],
    ['arms/*/arm*.toml', 'arms/a/b/arm-ios.toml', true],
    ['docs/*.md', 'docs/a/b.md', true],
    ['.changes/[0-9]*.md', '.changes/1.0.md', true],
    ['.changes/[0-9]*.md', '.changes/header.md', false],
    ['a[!0-9]', 'ax', true],
    ['a[^0-9]', 'a1', false],
    ['a[]x]', 'a]', true],
    ['a[[:digit:]]', 'a7', true],
    ['a[\\]]', 'a]', true],
    ['a?c', 'abc', true],
    ['a\\*', 'a*', true],
    ['a\\*', 'ab', false],
    ['a[', 'a[', true],
    ['a.(b)+{c}|$^', 'a.(b)+{c}|$^', true],
  ])('%s on %s is %p', (pattern, path, want) => {
    expect(toRegExp(pattern).test(path)).toBe(want)
  })

  test('! takes a path back out and a later pattern wins', () => {
    const reads = matcher({ ignore: ['docs/', '!docs/cli*', 'docs/cli.old'] }, [])
    expect([reads('docs/x'), reads('docs/cli.md'), reads('docs/cli.old'), reads('src/a')]).toEqual([
      false,
      true,
      false,
      true,
    ])
  })
})

describe('config', () => {
  test('a bad part is kept with its reason, a bad whole makes every part bad', () => {
    const { parts } = parseConfig(
      JSON.stringify({
        parts: {
          a: 1,
          b: { read: [] },
          c: { reads: 'x' },
          d: { ignore: [''] },
          e: { job: '' },
          f: { reads: ['[z-a]'] },
          g: { reads: ['[[:nope:]]'] },
        },
      }),
    )
    for (const part of parts.values()) expect(typeof part).toBe('string')
    for (const extra of [{ always: 'x' }, { always: ['[z-a]'] }, { alway: [] }])
      expect(
        typeof parseConfig(JSON.stringify({ parts: { a: {} }, ...extra })).parts.get('a'),
      ).toBe('string')
  })

  test.each(['{', '{}', '{"parts":{}}', '{"parts":{"a b":{}}}'])('%s names no part', (text) => {
    expect(() => parseConfig(text)).toThrow()
  })
})

describe('select --paths', () => {
  const selected = async (stdin: string, config?: unknown) => {
    const dir = await repo(config)
    expect(await cli(dir, ['select', '--paths'], { stdin })).toBe(0)
    return out.join(' ')
  }

  test('a docs-only list under ignore selects nothing', async () => {
    expect(await selected('docs/a.txt\nREADME.md\n')).toBe('app=false core=false')
  })
  test('an unknown path selects a part without reads', async () => {
    expect(await selected('unlisted.txt\n')).toBe('app=true core=false')
  })
  test('a path taken back out, an always path and the config itself select', async () => {
    expect(await selected('docs/cli.md\n')).toBe('app=true core=false')
    expect(await selected('toolchain.txt\n')).toBe('app=true core=true')
    expect(await selected('basalt-changed.json\n')).toBe('app=true core=true')
  })
  test('an empty list and a bad part select', async () => {
    expect(await selected('')).toBe('app=true core=true')
    expect(
      await selected('docs/a.txt', { parts: { a: { nope: 1 }, b: { reads: ['src/'] } } }),
    ).toBe('a=true b=false')
  })
  test('a config that names no part fails', async () => {
    const dir = await repo()
    await put(dir, 'basalt-changed.json', '{')
    expect(await cli(dir, ['select', '--paths'], { stdin: 'a' })).toBe(1)
    expect(out).toEqual([])
  })
})

interface Fake {
  id: number
  sha: string
  tree: string
  event?: string
  from?: string
  status?: string
  jobs: [name: string, conclusion: string | null][]
}

/** The two endpoints the bin reads, answering from a list of runs. */
function github(...runs: Fake[]): Api {
  return async (path) => {
    const jobs = /actions\/runs\/(\d+)\/jobs\?filter=latest&per_page=100&page=(\d+)$/.exec(path)
    if (jobs) {
      const found = runs.find((run) => run.id === Number(jobs[1]))?.jobs ?? []
      const page = Number(jobs[2])
      return {
        jobs: found
          .slice((page - 1) * 100, page * 100)
          .map(([name, conclusion]) => ({ name, conclusion })),
      }
    }
    const listed =
      /^repos\/o\/r\/actions\/workflows\/ci\.yml\/runs\?event=(\w+)&per_page=100$/.exec(path)
    if (!listed) throw new Error(`not an endpoint: ${path}`)
    return {
      workflow_runs: runs
        .filter((run) => (run.event ?? 'push') === listed[1])
        .map((run) => ({
          id: run.id,
          status: run.status ?? 'completed',
          event: run.event ?? 'push',
          head_sha: run.sha,
          head_commit: { tree_id: run.tree },
          head_repository: { full_name: run.from ?? 'o/r' },
        })),
    }
  }
}

const green: Fake['jobs'] = [
  ['app', 'success'],
  ['test core', 'success'],
]

/** A repository with a proven first commit and one commit on it that changes `file`. */
async function history(file: string) {
  const dir = await repo()
  const sha = git(dir, 'rev-parse', 'HEAD')
  const proven = { id: 1, sha, tree: tree(dir), jobs: green }
  await put(dir, file, 'new')
  const head = commit(dir)
  return { dir, proven, head }
}

async function selection(dir: string, api: Api): Promise<string> {
  expect(await cli(dir, ['select', '--workflow', 'ci.yml'], { api })).toBe(0)
  return out.join(' ')
}

describe('findProof', () => {
  test('a run outside the history proves the ancestor with its tree', async () => {
    const run = {
      id: 1,
      status: 'completed',
      event: 'pull_request',
      head_sha: 'rebased-away',
      head_commit: { tree_id: 'parent-tree' },
      head_repository: { full_name: 'o/r' },
    }
    const proof = await findProof('app', {
      repository: 'o/r',
      headTree: 'head-tree',
      runs: [run],
      jobsOf: async () => [{ name: 'app', conclusion: 'success' }],
      isAncestor: () => false,
      ancestorWithTree: (wanted) => (wanted === 'parent-tree' ? 'parent' : undefined),
    })
    expect(proof).toEqual({ sha: 'parent', sameTree: false })
  })
})

describe('select --workflow', () => {
  test('after a rebase merge the diff starts at the ancestor with the tree of the pull request run', async () => {
    const { dir, head } = await history('core/b.rs')
    const run = { id: 2, sha: 'f'.repeat(40), tree: tree(dir), event: 'pull_request', jobs: green }
    await put(dir, 'docs/x.txt')
    commit(dir)
    expect(await selection(dir, github(run))).toBe('app=false core=false')
    expect(await cli(dir, ['base', 'core', '--workflow', 'ci.yml'], { api: github(run) })).toBe(0)
    expect(out).toEqual([head])
  })

  test('each part reads the diff from its own proven base', async () => {
    const { dir, proven, head } = await history('core/b.rs')
    const api = github(proven, {
      id: 2,
      sha: head,
      tree: tree(dir),
      jobs: [
        ['app', 'success'],
        ['test core', 'skipped'],
      ],
    })
    await put(dir, 'docs/x.txt')
    commit(dir)
    expect(await selection(dir, api)).toBe('app=false core=true')
  })

  test('a change of the workflow selects', async () => {
    const { dir, proven } = await history('.github/workflows/ci.yml')
    expect(await selection(dir, github(proven))).toBe('app=true core=true')
  })

  test('a fork run is ignored', async () => {
    const { dir, proven } = await history('core/b.rs')
    const fork = {
      id: 2,
      sha: git(dir, 'rev-parse', 'HEAD'),
      tree: tree(dir),
      event: 'pull_request',
      from: 'x/r',
    }
    expect(await selection(dir, github(proven, { ...fork, jobs: green }))).toBe(
      'app=true core=true',
    )
  })

  test('an equal tree from a pull_request run skips, with no PR head in the checkout', async () => {
    const { dir } = await history('core/b.rs')
    const run = { id: 2, sha: 'f'.repeat(40), tree: tree(dir), event: 'pull_request', jobs: green }
    expect(await selection(dir, github(run))).toBe('app=false core=false')
    expect(await cli(dir, ['base', 'core', '--workflow', 'ci.yml'], { api: github(run) })).toBe(0)
    expect(out).toEqual([run.sha])
  })

  test('a run of another event proves nothing', async () => {
    const { dir } = await history('core/b.rs')
    const run = {
      id: 2,
      sha: git(dir, 'rev-parse', 'HEAD'),
      tree: tree(dir),
      event: 'schedule',
      jobs: green,
    }
    const api: Api = async () => ({
      workflow_runs: [{ ...run, head_repository: { full_name: 'o/r' } }],
    })
    expect(await selection(dir, api)).toBe('app=true core=true')
  })

  test('one red matrix job does not count, and an unfinished run proves no matrix', async () => {
    const { dir, proven, head } = await history('core/b.rs')
    const at = { sha: head, tree: tree(dir) }
    const many = Array.from({ length: 101 }, (_, n): [string, string] => [
      `test core (${n})`,
      'success',
    ])
    const base = (...runs: Fake[]) =>
      cli(dir, ['base', 'x', '--job', 'test core', '--workflow', 'ci.yml'], {
        api: github(...runs),
      })
    await base(proven, { id: 2, ...at, jobs: [...many, ['test core (red)', 'failure']] })
    expect(out).toEqual([proven.sha])
    await base(proven, { id: 2, ...at, status: 'in_progress', jobs: many })
    expect(out).toEqual([proven.sha])
    await base(proven, { id: 2, ...at, jobs: many })
    expect(out).toEqual([head])
  })

  test('a commit that is no ancestor is no base, and a job no run holds selects', async () => {
    const { dir, proven } = await history('core/b.rs')
    git(dir, 'checkout', '-q', '-b', 'other', proven.sha)
    await put(dir, 'other.txt')
    const other = commit(dir)
    const foreign = { id: 2, sha: other, tree: tree(dir), jobs: green }
    git(dir, 'checkout', '-q', 'master')
    expect(await selection(dir, github(foreign))).toBe('app=true core=true')
    expect(await selection(dir, github({ ...proven, jobs: [['app', 'success']] }))).toBe(
      'app=true core=true',
    )
  })

  test('an empty diff against a different tree selects', async () => {
    const { dir, proven } = await history('core/b.rs')
    git(dir, 'checkout', '-q', proven.sha)
    expect(await selection(dir, github({ ...proven, tree: 'other' }))).toBe('app=true core=true')
  })

  test('the lookups end after 30 runs', async () => {
    const { dir, proven, head } = await history('core/b.rs')
    const red = Array.from({ length: 30 }, (_, n) => ({
      id: n + 2,
      sha: head,
      tree: 'x',
      jobs: [],
    }))
    expect(await selection(dir, github(proven, ...red))).toBe('app=true core=true')
  })

  test('an API failure selects', async () => {
    const { dir } = await history('core/b.rs')
    const failing: Api = async () => {
      throw new Error('502')
    }
    expect(await selection(dir, failing)).toBe('app=true core=true')
    expect(await selection(dir, async () => ({}))).toBe('app=true core=true')
    const noJobs: Api = async (path) =>
      path.includes('/jobs') ? {} : github({ id: 1, sha: 'x', tree: tree(dir), jobs: [] })(path)
    expect(await selection(dir, noJobs)).toBe('app=true core=true')
    expect(await cli(dir, ['base', 'app', '--workflow', 'ci.yml'], { api: failing })).toBe(0)
    expect(out).toEqual([])
  })

  test('a missing repository or token selects', async () => {
    const { dir } = await history('core/b.rs')
    const envs: Record<string, string>[] = [{ GITHUB_REPOSITORY: '' }, { GH_TOKEN: '' }]
    for (const env of envs) {
      await cli(dir, ['select', '--workflow', 'ci.yml'], { env })
      expect(out).toEqual(['app=true', 'core=true'])
    }
  })

  test('the API is read over HTTP with the token, and an error status selects', async () => {
    const { dir, proven } = await history('core/b.rs')
    const api = github(proven)
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        if (request.headers.get('authorization') !== 'Bearer t')
          return new Response('no', { status: 401 })
        const url = new URL(request.url)
        return Response.json(await api(url.pathname.slice(1) + url.search))
      },
    })
    try {
      const env = { GITHUB_API_URL: server.url.origin, GH_TOKEN: 't' }
      await cli(dir, ['select', '--workflow', 'ci.yml'], { env })
      expect(out).toEqual(['app=true', 'core=true'])
      expect(err.join()).toContain('core/b.rs changed')
      await cli(dir, ['select', '--workflow', 'ci.yml'], { env: { ...env, GH_TOKEN: 'wrong' } })
      expect(err.join()).toContain('401')
    } finally {
      await server.stop(true)
    }
  })
})

describe('run', () => {
  const marker = join(root, 'ran')

  /** Whether the command ran. */
  async function ran(
    dir: string,
    part: string,
    env: Record<string, string> = {},
    extra: string[] = [],
  ) {
    await rm(marker, { force: true })
    expect(await cli(dir, ['run', part, ...extra, '--', 'touch', marker], { env })).toBe(0)
    return Bun.file(marker).exists()
  }

  test('only a change of what the part reads runs it, and CI and ALL run it all the same', async () => {
    const dir = await repo()
    expect(await ran(dir, 'core')).toBe(false)
    expect(out.join()).toContain('skipped, no change')
    expect(await ran(dir, 'core', { CI: 'true' })).toBe(true)
    expect(await ran(dir, 'core', { BASALT_CHANGED_ALL: '1' })).toBe(true)
    await put(dir, 'web/x.ts')
    expect(await ran(dir, 'core')).toBe(false)
    expect(await ran(dir, 'app')).toBe(true)
    await put(dir, 'core/b.rs')
    expect(await ran(dir, 'core')).toBe(true)
  })

  test('a committed change and a move out of a part count', async () => {
    const dir = await repo()
    await mkdir(join(dir, 'web'))
    git(dir, 'mv', 'core/a.rs', 'web/a.rs')
    expect(await ran(dir, 'core')).toBe(true)
    commit(dir)
    expect(await ran(dir, 'core', {}, ['--stamp-extra', 'again'])).toBe(true)
  })

  test('green content is not run twice; an edit, another command or toolchain and an old stamp run it', async () => {
    const dir = await repo()
    await put(dir, 'core/b.rs', 'one')
    await symlink('b.rs', join(dir, 'core/link'))
    await symlink('nowhere', join(dir, 'core/dangling'))
    expect(await ran(dir, 'core')).toBe(true)
    expect(await ran(dir, 'core')).toBe(false)
    expect(out.join()).toContain('green on this content')
    expect(await ran(dir, 'core', { CI: '1' })).toBe(true)
    expect(await ran(dir, 'core', {}, ['--stamp-extra', 'xcode 2'])).toBe(true)
    await put(dir, 'docs.txt')
    expect(await ran(dir, 'core')).toBe(false)
    await put(dir, 'core/b.rs', 'two')
    expect(await ran(dir, 'core')).toBe(true)
    await rm(join(dir, 'core/a.rs'))
    expect(await ran(dir, 'core')).toBe(true)
    const stamps = join(dir, '.git/basalt-proven')
    const old = new Date(Date.now() - 8 * 86_400_000)
    for (const file of readdirSync(stamps)) await utimes(join(stamps, file), old, old)
    expect(await ran(dir, 'core')).toBe(true)
    expect(readdirSync(stamps)).toHaveLength(1)
  })

  test('a red run keeps its exit code and leaves no stamp, nor does a file that changes under the run', async () => {
    const dir = await repo()
    await put(dir, 'core/b.rs', 'one')
    expect(await cli(dir, ['run', 'core', '--', 'sh', '-c', 'exit 3'])).toBe(3)
    expect(await cli(dir, ['run', 'core', '--', 'sh', '-c', 'exit 3'])).toBe(3)
    const change = ['run', 'core', '--', 'sh', '-c', 'echo x >>core/b.rs']
    await cli(dir, change)
    expect(existsSync(join(dir, '.git/basalt-proven'))).toBe(false)
  })

  test('doubt runs: no default branch, a nested repository, an unwritable stamp, a bad config', async () => {
    const dir = await repo()
    git(dir, 'update-ref', '-d', 'refs/remotes/origin/master')
    expect(await ran(dir, 'core')).toBe(true)
    git(dir, 'update-ref', 'refs/remotes/origin/trunk', 'HEAD')
    git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk')
    expect(await ran(dir, 'core')).toBe(false)

    await mkdir(join(dir, 'core/nested'))
    git(join(dir, 'core/nested'), 'init', '-q')
    await put(dir, 'core/nested/a')
    expect(await ran(dir, 'core')).toBe(true)
    expect(await ran(dir, 'core')).toBe(true)
    await rm(join(dir, 'core/nested'), { recursive: true })

    await put(dir, 'core/b.rs')
    await rm(join(dir, '.git/basalt-proven'), { recursive: true, force: true })
    await writeFile(join(dir, '.git/basalt-proven'), '')
    expect(await ran(dir, 'core')).toBe(true)
    expect(err.join()).toContain('no stamp')

    await put(dir, 'basalt-changed.json', '{"parts":{"core":{"nope":1}}}')
    expect(await ran(dir, 'core')).toBe(true)
    await put(dir, 'basalt-changed.json', '{')
    expect(await ran(dir, 'core')).toBe(true)
  })

  test('an unknown part and a bad call are refused', async () => {
    const dir = await repo()
    for (const argv of [
      ['run', 'nope', '--', 'true'],
      ['run', 'core'],
      ['base', 'core'],
      ['select'],
      ['select', '--paths', '--workflow', 'ci.yml'],
      ['--nope'],
    ])
      expect(await cli(dir, argv)).toBe(2)
    expect(await cli(dir, ['--help'])).toBe(0)
  })
})
