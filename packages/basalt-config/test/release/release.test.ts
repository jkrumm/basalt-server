/**
 * The `basalt-release` bin against a throwaway origin and stand-ins for `gh` and `npm`: nothing here reaches
 * GitHub or the registry. The stand-in `gh` writes every call to a log, shows one new run per dispatched workflow
 * and fails every call while a file says so; the stand-in `npm` serves the version in a file.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { chmod, cp, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { main } from '../../src/release/cli.ts'
import { git } from '../../src/release/git.ts'

const TIMEOUT_MS = 60_000
const REPO = join(import.meta.dir, '../../../..')
const RELEASE = join(import.meta.dir, '../../src/release')

const GH = `#!/usr/bin/env bash
echo "gh $*" >>"$STUB/calls"
[ -f "$STUB/gh-fails" ] && { echo "gh: no token" >&2; exit 4; }
case "$1 $2" in
  "repo view") echo acme/widgets ;;
  "run list")
    workflow=""
    while [ $# -gt 0 ]; do [ "$1" = --workflow ] && workflow="$2"; shift; done
    if [ "$workflow" = ci.yml ] || [ "$workflow" = check.yml ]; then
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
[ "$1" = view ] || exit 9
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
  // The release runs the changie of the repo it releases.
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

async function run(command: string[], options: { stdin?: string; cwd?: string } = {}) {
  const child = Bun.spawn(command, {
    cwd: options.cwd ?? work,
    env: {
      ...process.env,
      PATH: [join(root, 'bin'), dirname(process.execPath), process.env['PATH']].join(delimiter),
      STUB: stub,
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

async function ghCalls(): Promise<string[]> {
  const log = Bun.file(join(stub, 'calls'))
  if (!(await log.exists())) return []
  return (await log.text()).trimEnd().split('\n')
}

const dispatched = async () =>
  (await ghCalls()).filter((line) => line.startsWith('gh workflow run'))

const tool = (args: string[], options: { stdin?: string; cwd?: string } = {}) =>
  run([process.execPath, join(RELEASE, 'cli.ts'), ...args], options)

const release = (stdin: string, name = 'basalt-config', settings: string[] = []) =>
  tool(['release', name, ...settings], { stdin })

const wait = () =>
  run([
    'bash',
    '-c',
    'source "$1"; await_registry basalt-config 1.1.0 1.0.0',
    'wait',
    join(RELEASE, 'release.sh'),
  ])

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

describe('basalt-release', () => {
  test(
    'plan and dry preview from any directory of the repo and call no gh',
    async () => {
      await put(stub, { 'gh-fails': '' })
      const cwd = join(work, 'packages/basalt-config')
      const planned = await tool(['plan', 'basalt-config'], { cwd })
      const result = await tool(['dry', 'basalt-config'], { cwd })
      expect(result.code).toBe(0)
      expect(result.output).toContain('next:     1.0.0')
      expect(result.output).toContain('* A sentence.')
      expect(planned).toEqual(result)
      expect(await ghCalls()).toEqual([])
      expect(git(work, ['status', '--porcelain', '--untracked-files=no'])).toBe('')
    },
    TIMEOUT_MS,
  )

  test(
    'no verb, no package and an unknown flag are usage errors, another failure is one line',
    async () => {
      const log = spyOn(console, 'log').mockImplementation(() => {})
      const error = spyOn(console, 'error').mockImplementation(() => {})
      try {
        expect(await main(['--help'], work)).toBe(0)
        expect(await main([], work)).toBe(2)
        expect(await main(['plan', ''], work)).toBe(2)
        expect(await main(['release', ''], work)).toBe(2)
        expect(error).toHaveBeenLastCalledWith(expect.stringContaining('PKG is required'))
        expect(await main(['dry', 'basalt-config', '--after-publish', 'true'], work)).toBe(2)
        expect(await main(['plan', 'basalt-other'], work)).toBe(1)
      } finally {
        log.mockRestore()
        error.mockRestore()
      }
      expect(await main(['dry', 'basalt-server'], work)).toBe(0)
      const unknown = await tool(['plan', 'basalt-other'])
      expect(unknown).toEqual({
        code: 1,
        output:
          'no package "basalt-other" under packages/: it is one of basalt-config, basalt-server\n',
      })
    },
    TIMEOUT_MS,
  )

  test(
    'a gh that fails stops a release after its preview',
    async () => {
      await put(stub, { serves: '0.0.0\n', 'gh-fails': '' })
      const result = await release('1.0.0\n')
      expect(result.code).toBe(1)
      expect(result.output).toContain('next:     1.0.0')
      expect(result.output).toContain('gh is not authenticated')
      expect(await dispatched()).toEqual([])
    },
    TIMEOUT_MS,
  )

  test(
    'nothing is dispatched without the typed version or before the name is on npm',
    async () => {
      await put(stub, { serves: '0.0.0\n' })
      expect((await release('yes\n')).output).toContain('not confirmed')
      expect((await release('')).code).toBe(1)
      await rm(join(stub, 'serves'))
      expect((await release('1.0.0\n')).output).toContain(
        "as this repo's release notes say (docs/release.md or AGENTS.md)",
      )
      expect(await dispatched()).toEqual([])
      const unreleased = await release('', 'basalt-server')
      expect(unreleased.code).toBe(0)
      expect(unreleased.output).toContain('no release is due')
    },
    TIMEOUT_MS,
  )

  test(
    'nothing is dispatched for a commit the check workflow has not passed yet',
    async () => {
      await put(stub, { serves: '0.0.0\n', 'ci-pending': '' })
      const result = await release('1.0.0\n')
      expect(result.code).toBe(1)
      expect(result.output).toContain('check.yml has no successful push run')
      const named = await release('1.0.0\n', 'basalt-config', ['--check-workflow', 'ci.yml'])
      expect(named.output).toContain('ci.yml has no successful push run')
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
        `gh workflow run release.yml --repo acme/widgets --ref master -f package=basalt-config -f version=1.0.0 -f sha=${sha}`,
      ])
    },
    TIMEOUT_MS,
  )

  test(
    'the command after the publish gets the version, and its failure changes no exit code',
    async () => {
      const after = async (command: string, served: string) => {
        stub = await mkdtemp(join(root, 'stub-'))
        await put(stub, { serves: '0.0.0\n', 'then-serves': `${served}\n` })
        return release('1.0.0\n', 'basalt-config', ['--after-publish', command])
      }

      expect(await after('echo after the publish:', '1.0.0')).toMatchObject({
        code: 0,
        output: expect.stringContaining('after the publish: 1.0.0\n'),
      })

      // Published and still propagating.
      const failed = await after('echo after the publish: && false', '0.0.0')
      expect(failed.code).toBe(3)
      expect(failed.output).toContain('after the publish: ')
      expect(failed.output).toContain(
        'basalt-config@1.0.0 is published, but the command after it failed',
      )

      // A registry that serves something else is no published release.
      const other = await after('echo after the publish:', '0.0.9')
      expect(other.code).toBe(1)
      expect(other.output).not.toContain('after the publish: 1.0.0')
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
          'gh workflow run publish.yml --repo acme/widgets --ref basalt-config@1.0.0',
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
