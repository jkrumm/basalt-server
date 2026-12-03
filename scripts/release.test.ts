/**
 * The release wrapper and the publish pack, against a throwaway origin and stand-ins for `gh` and `npm`:
 * nothing here reaches GitHub or the registry. The stand-in `gh` writes every call to a log and shows one
 * new run per dispatched workflow; the stand-in `npm` serves the version in a file.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { chmod, cp, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { git } from './git.ts'

const TIMEOUT_MS = 60_000
const REPO = join(import.meta.dir, '..')

const GH = `#!/usr/bin/env bash
echo "gh $*" >>"$STUB/calls"
case "$1 $2" in
  "run list")
    workflow=""
    while [ $# -gt 0 ]; do [ "$1" = --workflow ] && workflow="$2"; shift; done
    if [ "$workflow" = ci.yml ]; then
      if [ -f "$STUB/ci-pending" ]; then echo false; else echo true; fi
      exit 0
    fi
    [ -f "$STUB/ran-$workflow" ] && echo 7
    ;;
  "workflow run")
    touch "$STUB/ran-$3"
    if [ "$3" = release.yml ]; then touch "$STUB/ran-publish.yml"; fi
    if [ -f "$STUB/then-serves" ]; then cp "$STUB/then-serves" "$STUB/serves"; fi
    ;;
esac
exit 0
`

const NPM = `#!/usr/bin/env bash
# Only \`view\` is answered here: packing is the real npm's.
[ "$1" = view ] || exec "$REAL_NPM" "$@"
if [ -f "$STUB/down" ]; then echo "npm error code ECONNRESET" >&2; exit 1; fi
case "$2" in
  *@*) [ -f "$STUB/has-version" ] && { echo "\${2#*@}"; exit 0; } ;;
  *) [ -f "$STUB/serves" ] && { cat "$STUB/serves"; exit 0; } ;;
esac
echo "npm error code E404" >&2
exit 1
`

let root = ''
let work = ''
let stub = ''

async function put(dir: string, files: Record<string, string>) {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await Bun.write(join(dir, path), content)
  }
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'release-test-'))
  const origin = join(root, 'origin')
  work = join(root, 'work')
  await mkdir(origin)
  git(origin, ['init', '-q', '-b', 'master'])
  git(origin, ['config', 'user.email', 'test@example.com'])
  git(origin, ['config', 'user.name', 'test'])
  await cp(join(REPO, 'scripts'), join(origin, 'scripts'), { recursive: true })
  await cp(join(REPO, '.changie.yaml'), join(origin, '.changie.yaml'))
  await put(origin, {
    '.gitignore': 'node_modules\n',
    'packages/basalt-config/package.json':
      '{ "name": "basalt-config", "version": "0.0.0", "files": ["index.js"] }\n',
    'packages/basalt-config/index.js': 'export {}\n',
    'packages/server/package.json': '{ "name": "basalt-server", "private": true }\n',
    '.changes/unreleased/one.yaml':
      'project: basalt-config\nkind: Added\nbody: A sentence.\ntime: 2026-01-01T00:00:00Z\n',
    '.changes/unreleased/basalt-config.lead.md': 'A lead.\n',
  })
  git(origin, ['add', '-A'])
  git(origin, ['commit', '-qm', 'feat: base'])
  git(root, ['clone', '-q', origin, work])
  // The release scripts run the changie of the checkout they sit in.
  await symlink(join(REPO, 'node_modules'), join(work, 'node_modules'))
  await put(join(root, 'bin'), { gh: GH, npm: NPM })
  await chmod(join(root, 'bin', 'gh'), 0o755)
  await chmod(join(root, 'bin', 'npm'), 0o755)
})

beforeEach(async () => {
  stub = await mkdtemp(join(root, 'stub-'))
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

async function bash(args: string[], options: { stdin?: string; cwd?: string } = {}) {
  const child = Bun.spawn(['bash', ...args], {
    cwd: options.cwd ?? work,
    env: {
      ...process.env,
      PATH: [join(root, 'bin'), dirname(process.execPath), process.env['PATH']].join(delimiter),
      STUB: stub,
      REAL_NPM: Bun.which('npm') ?? 'npm',
      REGISTRY_TIMEOUT: '0',
      REGISTRY_INTERVAL: '0',
    },
    stdin: new TextEncoder().encode(options.stdin ?? ''),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { code, output: stdout + stderr }
}

async function dispatched(): Promise<string[]> {
  const log = Bun.file(join(stub, 'calls'))
  if (!(await log.exists())) return []
  return (await log.text()).split('\n').filter((line) => line.startsWith('gh workflow run'))
}

const release = (stdin: string, name = 'basalt-config') =>
  bash(['scripts/release.sh', 'release', name], { stdin })

const wait = () =>
  bash(['-c', 'source scripts/release.sh; await_registry basalt-config 1.1.0 1.0.0'])

describe('the registry wait', () => {
  test('ends well on the wanted version', async () => {
    await put(stub, { serves: '1.1.0\n' })
    expect((await wait()).code).toBe(0)
  })

  test('has its own code while the previous version is still served', async () => {
    await put(stub, { serves: '1.0.0\n' })
    const result = await wait()
    expect(result.code).toBe(3)
    expect(result.output).toContain('do not release again')
  })

  test('fails on another version and on an unreadable registry', async () => {
    await put(stub, { serves: '1.0.9\n' })
    expect((await wait()).code).toBe(1)
    await put(stub, { down: '' })
    expect((await wait()).code).toBe(1)
  })
})

describe('make release-dry and make release', () => {
  test(
    'a dry run previews and dispatches nothing',
    async () => {
      const result = await bash(['scripts/release.sh', 'dry', 'basalt-config'])
      expect(result.code).toBe(0)
      expect(result.output).toContain('next:     1.0.0')
      expect(result.output).toContain('* A sentence.')
      expect(await dispatched()).toEqual([])
      expect(git(work, ['status', '--porcelain', '--untracked-files=no'])).toBe('')
    },
    TIMEOUT_MS,
  )

  test('no package is a usage error', async () => {
    const result = await bash(['scripts/release.sh', 'release', ''])
    expect(result.code).toBe(2)
    expect(result.output).toContain('PKG is required')
  })

  test(
    'nothing is dispatched without the typed version or before the name is on npm',
    async () => {
      await put(stub, { serves: '0.0.0\n' })
      expect((await release('yes\n')).output).toContain('not confirmed')
      expect((await release('')).code).toBe(1)
      await rm(join(stub, 'serves'))
      expect((await release('1.0.0\n')).output).toContain('npm-bootstrap.sh basalt-config')
      expect(await dispatched()).toEqual([])
      const unreleased = await release('', 'basalt-server')
      expect(unreleased.code).toBe(0)
      expect(unreleased.output).toContain('no release is due')
    },
    TIMEOUT_MS,
  )

  test(
    'nothing is dispatched for a commit ci has not passed yet',
    async () => {
      await put(stub, { serves: '0.0.0\n', 'ci-pending': '' })
      const result = await release('1.0.0\n')
      expect(result.code).toBe(1)
      expect(result.output).toContain('ci has no successful push run')
      expect(await dispatched()).toEqual([])
    },
    TIMEOUT_MS,
  )

  test(
    'a confirmed release dispatches the release workflow and waits for the registry',
    async () => {
      await put(stub, { serves: '0.0.0\n', 'then-serves': '1.0.0\n' })
      const result = await release('1.0.0\n')
      expect(result.output).toContain('the registry serves basalt-config@1.0.0')
      expect(result.code).toBe(0)
      const sha = git(work, ['rev-parse', 'origin/master']).trim()
      expect(await dispatched()).toEqual([
        `gh workflow run release.yml --repo jkrumm/basalt-server --ref master -f package=basalt-config -f version=1.0.0 -f sha=${sha}`,
      ])
    },
    TIMEOUT_MS,
  )

  test(
    'a tag npm does not serve is published again from the tag',
    async () => {
      git(join(root, 'origin'), ['tag', 'basalt-config@1.0.0'])
      try {
        await put(stub, { serves: '0.0.0\n', 'then-serves': '1.0.0\n' })
        expect((await release('1.0.0\n')).code).toBe(0)
        expect(await dispatched()).toEqual([
          'gh workflow run publish.yml --repo jkrumm/basalt-server --ref basalt-config@1.0.0',
        ])
        await put(stub, { 'has-version': '' })
        await rm(join(stub, 'calls'))
        expect((await release('')).code).toBe(0)
        expect(await dispatched()).toEqual([])
      } finally {
        git(join(root, 'origin'), ['tag', '-d', 'basalt-config@1.0.0'])
        git(work, ['tag', '-d', 'basalt-config@1.0.0'])
      }
    },
    TIMEOUT_MS,
  )
})

async function pack(tag: string) {
  const out = await mkdtemp(join(root, 'pack-'))
  return bash(['scripts/release-pack.sh', tag, out])
}

describe('the publish pack', () => {
  test(
    'packs the tag version and leaves the tree as it was',
    async () => {
      const result = await pack('basalt-config@1.2.3')
      expect(result.output).toContain('basalt-config-1.2.3.tgz')
      expect(result.code).toBe(0)
      expect(git(work, ['status', '--porcelain', '--untracked-files=no'])).toBe('')
    },
    TIMEOUT_MS,
  )

  test(
    'refuses a private package and a ref that is no release tag',
    async () => {
      expect((await pack('basalt-server@1.0.0')).output).toContain('is private')
      expect((await pack('v1.0.0')).output).toContain('is no release tag')
      expect((await pack('basalt-config@1.0')).code).toBe(1)
    },
    TIMEOUT_MS,
  )
})
