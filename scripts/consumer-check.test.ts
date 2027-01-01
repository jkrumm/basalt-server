import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { main, onSignals, serverRepo, type Options } from './consumer-check.ts'

// Each case packs, adds a worktree and installs, which takes seconds on a loaded host.
const TIMEOUT_MS = 60_000

// The gate passes only inside a checkout that has both packages installed.
const GATE = `check:
\t@pwd > "$(MARKER)"
\t@test -d node_modules/basalt-server
\t@test -d node_modules/basalt-config
\t@test ! -f FAIL
`

let root: string
let sources: string
let packageDirs: string[]

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'consumer-check-fixture-'))
  sources = join(root, 'sources')
  // Stand-ins for the two packages: the real ones will have peers, and this test runs offline.
  packageDirs = [
    await fixturePackage('basalt-config', {}),
    // A version that exists nowhere: it installs only when the override picks the tarball.
    await fixturePackage('basalt-server', { 'basalt-config': '9999.0.0' }),
  ]
})
afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

async function fixturePackage(name: string, dependencies: object): Promise<string> {
  const dir = join(root, 'packages', name)
  const manifest = { name, version: '0.0.0', exports: './index.js', dependencies }
  await Bun.write(join(dir, 'package.json'), JSON.stringify(manifest))
  await Bun.write(join(dir, 'index.js'), 'export {}\n')
  return dir
}

async function git(repo: string, ...args: string[]): Promise<string> {
  const env = { ...process.env }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[key]
  const config = [
    'user.name=fixture',
    'user.email=fixture@example.com',
    'commit.gpgsign=false',
    'core.hooksPath=/dev/null',
  ].flatMap((entry) => ['-c', entry])
  const child = Bun.spawn(['git', '-C', repo, ...config, ...args], { env, stdout: 'pipe' })
  const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
  if (code !== 0) throw new Error(`git ${args.join(' ')} exited ${code}`)
  return stdout.trim()
}

type Server = { name: string; repo: string; marker: string }

/** A committed server repo. `files` adds to or replaces its package.json and Makefile. */
async function server(
  name: string,
  files: Record<string, string> = {},
  branch = 'master',
): Promise<Server> {
  const repo = join(sources, name)
  const marker = join(root, `${name}.marker`)
  await mkdir(repo, { recursive: true })
  await git(repo, 'init', '--quiet', `--initial-branch=${branch}`)
  const all: Record<string, string> = {
    'package.json': JSON.stringify({ name, private: true }),
    Makefile: `MARKER = ${marker}\n${GATE}`,
    // Nothing listens there: an install that needs a registry fails.
    'bunfig.toml': '[install]\nregistry = "http://127.0.0.1:1/"\n',
    ...files,
  }
  for (const [path, content] of Object.entries(all)) await Bun.write(join(repo, path), content)
  await git(repo, 'add', '--all')
  await git(repo, 'commit', '--quiet', '--message', 'fixture')
  return { name, repo, marker }
}

/** Everything the check must leave as it found it. */
async function state(repo: string): Promise<string[]> {
  return Promise.all([
    git(repo, 'worktree', 'list', '--porcelain'),
    git(repo, 'status', '--porcelain'),
    git(repo, 'for-each-ref'),
    git(repo, 'symbolic-ref', 'HEAD'),
    git(repo, 'stash', 'list'),
  ])
}

async function consumerCheck(
  argv: string[],
  options: Options = {},
): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = []
  const code = await main(argv, {
    sources,
    packageDirs,
    output: 'ignore',
    log: (line) => lines.push(line),
    signals: new EventEmitter(),
    ...options,
  })
  return { code, lines }
}

/** Where the gate ran. */
const gateDir = async (marker: string): Promise<string> => (await Bun.file(marker).text()).trim()

async function until(path: string): Promise<void> {
  while (!existsSync(path)) await Bun.sleep(20)
}

function alive(pid: number): boolean {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}

describe('consumer check', () => {
  test(
    'runs the gate of the default branch in a scratch worktree with both packages installed',
    async () => {
      const { name, repo, marker } = await server('clean')
      // A half-edited checkout: neither file may reach the verdict, and both stay.
      await Bun.write(join(repo, 'FAIL'), '')
      await Bun.write(join(repo, 'package.json'), 'not json')
      const before = await state(repo)

      const { code, lines } = await consumerCheck([name])

      expect(lines.at(-1)).toBe('consumer check: pass; scratch worktree removed')
      expect(code).toBe(0)
      const dir = await gateDir(marker)
      expect(dir).not.toStartWith(repo)
      expect(existsSync(dir)).toBe(false)
      expect(await state(repo)).toEqual(before)
      expect(await Bun.file(join(repo, 'package.json')).text()).toBe('not json')
    },
    TIMEOUT_MS,
  )

  test(
    'is red with the exit code of a failing gate and still cleans up',
    async () => {
      const { name, repo, marker } = await server('red', { FAIL: '' })
      const before = await state(repo)

      const { code, lines } = await consumerCheck([name])

      expect(code).toBe(2)
      expect(lines.at(-1)).toBe(
        'consumer check: fail (make check exited 2); scratch worktree removed',
      )
      expect(existsSync(await gateDir(marker))).toBe(false)
      expect(await state(repo)).toEqual(before)
    },
    TIMEOUT_MS,
  )

  test(
    'adds the tarballs to the workspace package PKG names and formats what it edited',
    async () => {
      const marker = join(root, 'workspace.marker')
      const { name } = await server('workspace', {
        'package.json': JSON.stringify({
          private: true,
          workspaces: ['apps/*'],
          devDependencies: { oxfmt: 'file:./tools/oxfmt' },
        }),
        'tools/oxfmt/package.json': JSON.stringify({
          name: 'oxfmt',
          version: '0.0.0',
          bin: 'bin.sh',
        }),
        'tools/oxfmt/bin.sh': '#!/bin/sh\nfor file in "$@"; do echo >> "$file"; done\n',
        'apps/api/package.json': JSON.stringify({
          name: 'api',
          devDependencies: { 'basalt-config': '9999.0.0' },
        }),
        // The edited manifests: the specifier stays in its section, and each file was formatted.
        Makefile: `check:
\t@pwd > "${marker}"
\t@grep -A2 devDependencies apps/api/package.json | grep -q '"basalt-config": "file:'
\t@grep -A2 '"dependencies"' apps/api/package.json | grep -q '"basalt-server": "file:'
\t@grep -q overrides package.json
\t@test -z "$$(tail -n 1 package.json)"
\t@test -z "$$(tail -n 1 apps/api/package.json)"
`,
      })
      await chmod(join(sources, name, 'tools/oxfmt/bin.sh'), 0o755)
      await git(join(sources, name), 'commit', '--quiet', '--all', '--allow-empty', '-m', 'mode')

      const { code, lines } = await consumerCheck([name, 'apps/api'])

      expect(lines.at(-1)).toBe('consumer check: pass; scratch worktree removed')
      expect(code).toBe(0)
    },
    TIMEOUT_MS,
  )

  test(
    'formats what it edited with bun fmt when the server has no oxfmt bin',
    async () => {
      // With a config, bun fmt sorts a package.json: the dependencies the check appends are out of order.
      const { name } = await server('bun-fmt', {
        'package.json': JSON.stringify({ private: true, devDependencies: {} }),
        'oxfmt.config.ts': 'export default {}\n',
        Makefile: 'check:\n\t@bun fmt --no-script --check package.json\n',
      })

      const { code, lines } = await consumerCheck([name])

      expect(lines.at(-1)).toBe('consumer check: pass; scratch worktree removed')
      expect(code).toBe(0)
    },
    TIMEOUT_MS,
  )

  test(
    'does not fail on oxfmt finding no manifest to format, when the server ignores them',
    async () => {
      // Stands in for oxfmt: an ignored path is no target, so it exits 2 unless told the pattern may be unmatched.
      const fakeOxfmt = [
        '#!/bin/sh',
        'for arg in "$@"; do',
        '  [ "$arg" = --no-error-on-unmatched-pattern ] && exit 0',
        'done',
        "echo 'Expected at least one target file.' >&2",
        'exit 2',
        '',
      ].join('\n')
      const { name } = await server('ignores-manifests', {
        'package.json': JSON.stringify({
          private: true,
          devDependencies: { oxfmt: 'file:./tools/oxfmt' },
        }),
        'tools/oxfmt/package.json': JSON.stringify({
          name: 'oxfmt',
          version: '0.0.0',
          bin: 'bin.sh',
        }),
        'tools/oxfmt/bin.sh': fakeOxfmt,
      })
      await chmod(join(sources, name, 'tools/oxfmt/bin.sh'), 0o755)
      await git(join(sources, name), 'commit', '--quiet', '--all', '--allow-empty', '-m', 'mode')

      const { code, lines } = await consumerCheck([name])

      expect(lines.at(-1)).toBe('consumer check: pass; scratch worktree removed')
      expect(code).toBe(0)
    },
    TIMEOUT_MS,
  )

  test(
    'packs each package at the exact version the server pins it to',
    async () => {
      const { name } = await server('pinned', {
        'package.json': JSON.stringify({
          private: true,
          dependencies: { 'basalt-config': '1.2.3' },
        }),
        Makefile:
          'check:\n\t@grep -q \'"version": "1.2.3"\' node_modules/basalt-config/package.json\n',
      })

      const { code, lines } = await consumerCheck([name])

      expect(lines.at(-1)).toBe('consumer check: pass; scratch worktree removed')
      expect(code).toBe(0)
    },
    TIMEOUT_MS,
  )

  test(
    'aligns the tool pins a server lags in its scratch copy, so its gate runs past the pin compare',
    async () => {
      // The base as the tree has it: the server's scratch copy must hold the tool pins it names.
      const base = join(root, 'lagging', 'basalt-config')
      await Bun.write(
        join(base, 'package.json'),
        JSON.stringify({
          name: 'basalt-config',
          version: '1.9.0',
          toolPins: { oxfmt: '0.81.0', bun: '1.5.0' },
        }),
      )
      await Bun.write(
        join(base, 'src', 'pins.ts'),
        await Bun.file(
          resolve(import.meta.dir, '..', 'packages', 'basalt-config', 'src', 'pins.ts'),
        ).text(),
      )
      // The tool resolves offline: a file package at the pinned version, named by an override.
      const { name } = await server('lagging', {
        'package.json': JSON.stringify({
          private: true,
          packageManager: 'bun@1.4.5',
          dependencies: { 'basalt-config': '1.8.0' },
          devDependencies: { oxfmt: '0.80.0' },
          overrides: { oxfmt: 'file:./tools/oxfmt' },
        }),
        'tools/oxfmt/package.json': JSON.stringify({ name: 'oxfmt', version: '0.81.0' }),
        Makefile: 'check:\n\t@bun node_modules/basalt-config/src/pins.ts package.json\n',
      })

      const { code, lines } = await consumerCheck([name], { packageDirs: [base] })

      expect(lines.at(-1)).toBe('consumer check: pass; scratch worktree removed')
      expect(code).toBe(0)
    },
    TIMEOUT_MS,
  )

  test(
    'declares what the locked release installed itself and the tree leaves to the server',
    async () => {
      const packed = join(root, 'left', 'basalt-server')
      await Bun.write(
        join(packed, 'package.json'),
        JSON.stringify({
          name: 'basalt-server',
          version: '3.0.0',
          peerDependencies: { sdk: '1.0.0', driver: '1.0.0' },
          peerDependenciesMeta: { sdk: { optional: true }, driver: { optional: true } },
        }),
      )
      const locked = ['basalt-server@2.0.0', '', { dependencies: { sdk: '1.0.0' } }, 'sha512-x']
      const { name } = await server('left', {
        'package.json': JSON.stringify({
          name: 'left',
          private: true,
          // `sdk` resolves offline, whatever version the manifest asks for.
          overrides: { sdk: 'file:./tools/sdk' },
        }),
        'bun.lock': JSON.stringify({
          lockfileVersion: 1,
          workspaces: { '': { name: 'left' } },
          packages: { 'basalt-server': locked },
        }),
        'tools/sdk/package.json': JSON.stringify({ name: 'sdk', version: '1.0.0' }),
        // `driver` was a peer for the locked release too: the server does without it.
        Makefile: `check:
\t@grep -q '"sdk": "1.0.0"' package.json
\t@test -d node_modules/sdk
\t@! grep -q driver package.json
`,
      })

      const { code, lines } = await consumerCheck([name], { packageDirs: [packed] })

      expect(lines).toContain(
        'consumer check: declared as an upgrading server does (MIGRATING.md): sdk@1.0.0',
      )
      expect(lines.at(-1)).toBe('consumer check: pass; scratch worktree removed')
      expect(code).toBe(0)
    },
    TIMEOUT_MS,
  )

  test.each([
    ['moves to', 'the set of the base pins', '1.96.0', '1.95.0', ['0.74.4', '1.96.0', '7.0.2009']],
    ['keeps', 'with no set for them', '1.97.0', '1.95.0', ['0.74.1', '1.95.0', '7.0.2008']],
    ['keeps', 'beside a catalog entry', '1.96.0', 'catalog:', ['0.74.1', 'catalog:', '7.0.2008']],
  ])(
    'in a manifest with @effect/tsgo that lags, %s %s',
    async (_verb, which, oxlint, asked, [tsgo, apiOxlint, apiTsgolint]) => {
      const fixture = `effect-${which.replaceAll(' ', '-')}`
      const base = join(root, fixture, 'basalt-config')
      const toolPins = { oxlint }
      await Bun.write(
        join(base, 'package.json'),
        JSON.stringify({ name: 'basalt-config', version: '1.9.0', toolPins }),
      )
      const packed = join(root, fixture, 'basalt-server')
      await Bun.write(
        join(packed, 'package.json'),
        JSON.stringify({ name: 'basalt-server', version: '1.9.0' }),
      )
      const set = { '@effect/tsgo': '0.74.4', oxlint: '1.96.0', 'oxlint-tsgolint': '7.0.2009' }
      await Bun.write(join(packed, 'effect-tools.json'), JSON.stringify({ sets: [set] }))
      const lagging = { oxlint: '1.95.0', 'oxlint-tsgolint': '7.0.2008' }
      const tools = ['@effect/tsgo', 'oxlint', 'oxlint-tsgolint']
      const { name } = await server(fixture, {
        'package.json': JSON.stringify({
          private: true,
          workspaces: ['apps/*'],
          catalog: { oxlint: '1.95.0' },
          devDependencies: lagging,
          // The tools resolve offline, whatever version a manifest asks for.
          overrides: Object.fromEntries(tools.map((tool) => [tool, `file:./tools/${tool}`])),
        }),
        ...Object.fromEntries(
          tools.map((tool) => [
            `tools/${tool}/package.json`,
            JSON.stringify({ name: tool, version: '0.0.0' }),
          ]),
        ),
        'apps/api/package.json': JSON.stringify({
          name: 'api',
          devDependencies: { '@effect/tsgo': '0.74.1', ...lagging, oxlint: asked },
        }),
        // The root has no Effect lint: its oxlint always moves to the base's pin.
        Makefile: `check:
\t@grep -q '"oxlint": "${oxlint}"' package.json
\t@grep -q '"@effect/tsgo": "${tsgo}"' apps/api/package.json
\t@grep -q '"oxlint": "${apiOxlint}"' apps/api/package.json
\t@grep -q '"oxlint-tsgolint": "${apiTsgolint}"' apps/api/package.json
`,
      })

      const { code, lines } = await consumerCheck([name, 'apps/api'], {
        packageDirs: [base, packed],
      })

      expect(lines.at(-1)).toBe('consumer check: pass; scratch worktree removed')
      expect(code).toBe(0)
    },
    TIMEOUT_MS,
  )

  test(
    'refuses a target that runs nothing, before the install',
    async () => {
      const { name } = await server('no-recipe', {
        // An install would fail, so reaching it shows in the verdict.
        'package.json': JSON.stringify({ dependencies: { gone: 'file:./gone' } }),
        Makefile: '.PHONY: check types\ncheck:\n\t@true\n',
      })

      const { code, lines } = await consumerCheck([name, '', 'types'])

      expect(code).toBe(1)
      expect(lines.at(-1)).toBe(
        'consumer check: fail (make types runs nothing here: pass a TARGET that has a recipe); scratch worktree removed',
      )
    },
    TIMEOUT_MS,
  )

  test(
    'runs a target whose recipes are all in its prerequisites, each of them once',
    async () => {
      const marker = join(root, 'aggregate.marker')
      const { name } = await server('aggregate', {
        Makefile: `.PHONY: all part
all: part
part:
\t@$(MAKE) --no-print-directory leaf; echo part >> "${marker}"
leaf:
\t@echo leaf >> "${marker}"
`,
      })

      const { code, lines } = await consumerCheck([name, '', 'all'])

      expect(lines.at(-1)).toBe('consumer check: pass; scratch worktree removed')
      expect(code).toBe(0)
      expect(await Bun.file(marker).text()).toBe('leaf\npart\n')
    },
    TIMEOUT_MS,
  )

  test(
    'takes the branch origin/HEAD names over a local master',
    async () => {
      const { name, repo } = await server('tracked')
      await git(repo, 'update-ref', 'refs/remotes/origin/trunk', 'HEAD')
      await git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk')
      await Bun.write(join(repo, 'FAIL'), '')
      await git(repo, 'add', 'FAIL')
      await git(repo, 'commit', '--quiet', '--message', 'only on the local branch')

      const { code, lines } = await consumerCheck([name])

      expect(lines[0]).toContain('refs/remotes/origin/trunk')
      expect(code).toBe(0)
    },
    TIMEOUT_MS,
  )

  test(
    'takes main without origin/HEAD and master',
    async () => {
      const { name } = await server('on-main', {}, 'main')
      const { code, lines } = await consumerCheck([name])
      expect(lines[0]).toContain('refs/heads/main')
      expect(code).toBe(0)
    },
    TIMEOUT_MS,
  )

  test('is red for a repo without a default branch', async () => {
    const { name } = await server('elsewhere', {}, 'work')
    const { code, lines } = await consumerCheck([name])
    expect(code).toBe(1)
    expect(lines).toEqual([expect.stringContaining('has no default branch')])
  })

  test(
    'is red and cleans up when the check cannot reach the gate',
    async () => {
      const broken = await server('uninstallable', {
        'package.json': JSON.stringify({ dependencies: { gone: 'file:./gone' } }),
      })
      const bare = await server('no-package')
      for (const [argv, reason] of [
        [[broken.name], 'bun install exited'],
        [[bare.name, 'apps/none'], 'no apps/none/package.json on the default branch'],
      ] as const) {
        const repo = join(sources, argv[0])
        const before = await state(repo)
        const { code, lines } = await consumerCheck([...argv])
        expect(code).toBe(1)
        expect(lines.at(-1)).toContain(`fail (${reason}`)
        expect(lines.at(-1)).toEndWith('; scratch worktree removed')
        expect(await state(repo)).toEqual(before)
      }
    },
    TIMEOUT_MS,
  )

  test(
    'kills what the gate left running',
    async () => {
      const marker = join(root, 'leftover.marker')
      const { name } = await server('leftover', {
        Makefile: `check:\n\t@sleep 300 >/dev/null 2>&1 & echo $$! > "${marker}"\n`,
      })

      const { code } = await consumerCheck([name])

      expect(code).toBe(0)
      const pid = Number(await Bun.file(marker).text())
      // The kill is delivered at once; reaping the orphan takes a moment.
      for (let waited = 0; alive(pid) && waited < 5000; waited += 20) await Bun.sleep(20)
      expect(alive(pid)).toBe(false)
    },
    TIMEOUT_MS,
  )

  // `make` waits for its recipe, so a recipe that ignores SIGTERM needs the SIGKILL.
  test.each([
    ['obeys', '', 'SIGINT', 130],
    ['ignores', "trap '' TERM; ", 'SIGTERM', 143],
  ])(
    'stops a gate that %s SIGTERM when a signal arrives, and cleans up',
    async (kind, trap, signal, expected) => {
      const marker = join(root, `${kind}.marker`)
      const { name, repo } = await server(kind, {
        Makefile: `check:\n\t@${trap}pwd > "${marker}"; sleep 30\n`,
      })
      const before = await state(repo)
      const signals = new EventEmitter()

      const running = consumerCheck([name], { signals, graceMs: 200 })
      await until(marker)
      signals.emit(signal)
      const { code, lines } = await running

      expect(code).toBe(expected)
      expect(lines.at(-1)).toBe(
        `consumer check: fail (stopped by ${signal}); scratch worktree removed`,
      )
      expect(await state(repo)).toEqual(before)
    },
    TIMEOUT_MS,
  )

  test(
    'cleans up when the process itself gets a signal',
    async () => {
      const marker = join(root, 'process.marker')
      const { name, repo } = await server('process', {
        Makefile: `check:\n\t@pwd > "${marker}"; sleep 30\n`,
      })
      const before = await state(repo)
      const driver = join(root, 'driver.ts')
      await Bun.write(
        driver,
        `import { main } from ${JSON.stringify(resolve(import.meta.dir, 'consumer-check.ts'))}
process.exit(await main([${JSON.stringify(name)}], ${JSON.stringify({ sources, packageDirs, output: 'ignore' })}))
`,
      )
      const child = Bun.spawn([process.execPath, driver], { stdout: 'pipe' })
      await until(marker)
      child.kill('SIGTERM')

      expect(await child.exited).toBe(143)
      expect(await new Response(child.stdout).text()).toEndWith(
        'fail (stopped by SIGTERM); scratch worktree removed\n',
      )
      expect(await state(repo)).toEqual(before)
    },
    TIMEOUT_MS,
  )
})

describe('a package with its own lockfile', () => {
  const nested = {
    'package.json': JSON.stringify({ private: true }),
    'server/package.json': JSON.stringify({
      name: 'nested-server',
      dependencies: { 'basalt-server': '9999.0.0' },
    }),
    'server/bun.lock':
      '{ "lockfileVersion": 1, "workspaces": { "": { "name": "nested-server" } } }\n',
    'server/bunfig.toml': '[install]\nregistry = "http://127.0.0.1:1/"\n',
  }

  test(
    'is installed there, and TARGET picks the part of the gate that runs',
    async () => {
      const { name, repo } = await server('nested', {
        ...nested,
        // `check` is red: only the named target may run.
        Makefile: `check:
\t@exit 1
check-server:
\t@test -d server/node_modules/basalt-server
\t@test -d server/node_modules/basalt-config
\t@test ! -e node_modules
`,
      })
      const before = await state(repo)

      const { code, lines } = await consumerCheck([name, 'server', 'check-server'])

      expect(lines.at(-1)).toBe('consumer check: pass; scratch worktree removed')
      expect(code).toBe(0)
      expect(await state(repo)).toEqual(before)
      const red = await consumerCheck([name, 'server'])
      expect(red.lines.at(-1)).toBe(
        'consumer check: fail (make check exited 2); scratch worktree removed',
      )
    },
    TIMEOUT_MS,
  )

  test(
    'is not left out by a check at the root, which is refused before the gate',
    async () => {
      const { name, marker } = await server('nested-unreached', nested)

      const { code, lines } = await consumerCheck([name])

      expect(code).toBe(1)
      expect(lines.at(-1)).toBe(
        'consumer check: fail (the root does not declare basalt-server: pass PKG=server); scratch worktree removed',
      )
      expect(existsSync(marker)).toBe(false)
    },
    TIMEOUT_MS,
  )

  test(
    'is refused at the root for a packed package the root does not declare, though it declares another',
    async () => {
      const { name, marker } = await server('nested-partial', {
        ...nested,
        'package.json': JSON.stringify({
          private: true,
          dependencies: { 'basalt-config': '1.2.3' },
        }),
      })

      const { code, lines } = await consumerCheck([name])

      expect(code).toBe(1)
      expect(lines.at(-1)).toBe(
        'consumer check: fail (the root does not declare basalt-server: pass PKG=server); scratch worktree removed',
      )
      expect(existsSync(marker)).toBe(false)
    },
    TIMEOUT_MS,
  )
})

describe('a root run in a workspace', () => {
  const workspace = (dependencies: object) => ({
    'package.json': JSON.stringify({ private: true, workspaces: ['apps/*'], dependencies }),
    'apps/api/package.json': JSON.stringify({
      name: 'api',
      dependencies: { 'basalt-server': '9999.0.0' },
    }),
  })

  test(
    'is refused before the install when only a workspace declares a packed package',
    async () => {
      const { name, marker } = await server('ws-member', workspace({ 'basalt-config': '1.2.3' }))

      const { code, lines } = await consumerCheck([name])

      expect(code).toBe(1)
      expect(lines.at(-1)).toBe(
        'consumer check: fail (the root does not declare basalt-server: pass PKG=apps/api); scratch worktree removed',
      )
      expect(existsSync(marker)).toBe(false)
    },
    TIMEOUT_MS,
  )

  test(
    'adds no package the root did not declare when no workspace declares it either',
    async () => {
      const { name } = await server('ws-root-only', {
        'package.json': JSON.stringify({
          private: true,
          workspaces: ['apps/*'],
          dependencies: { 'basalt-config': '1.2.3' },
        }),
        Makefile: `check:
\t@test -d node_modules/basalt-config
\t@test "$$(grep -c '"basalt-server"' package.json)" = 1
`,
      })

      const { code, lines } = await consumerCheck([name])

      expect(lines.at(-1)).toBe('consumer check: pass; scratch worktree removed')
      expect(code).toBe(0)
    },
    TIMEOUT_MS,
  )

  test(
    'leaves out what the locked release of an undeclared package installed',
    async () => {
      const packed = join(root, 'ws-left', 'basalt-server')
      await Bun.write(
        join(packed, 'package.json'),
        JSON.stringify({
          name: 'basalt-server',
          version: '3.0.0',
          peerDependencies: { sdk: '1.0.0' },
          peerDependenciesMeta: { sdk: { optional: true } },
        }),
      )
      const locked = ['basalt-server@2.0.0', '', { dependencies: { sdk: '1.0.0' } }, 'sha512-x']
      const { name } = await server('ws-locked', {
        'package.json': JSON.stringify({
          name: 'ws-locked',
          private: true,
          workspaces: ['apps/*'],
          dependencies: { 'basalt-config': '1.2.3' },
        }),
        'bun.lock': JSON.stringify({
          lockfileVersion: 1,
          workspaces: { '': { name: 'ws-locked' } },
          packages: { 'basalt-server': locked },
        }),
        Makefile: 'check:\n\t@! grep -q sdk package.json\n',
      })

      const { code, lines } = await consumerCheck([name], {
        packageDirs: [join(root, 'packages', 'basalt-config'), packed],
      })

      expect(lines.at(-1)).toBe('consumer check: pass; scratch worktree removed')
      expect(code).toBe(0)
    },
    TIMEOUT_MS,
  )

  test(
    'is refused when nothing declares a packed package',
    async () => {
      const { name } = await server('ws-none', {
        'package.json': JSON.stringify({ private: true, workspaces: ['apps/*'] }),
      })

      const { code, lines } = await consumerCheck([name])

      expect(code).toBe(1)
      expect(lines.at(-1)).toContain('nothing in this workspace declares')
    },
    TIMEOUT_MS,
  )
})

describe('refusals', () => {
  test('refuses what is not the name of a repository, in one line', async () => {
    await mkdir(join(sources, 'plain'), { recursive: true })
    for (const [argv, reason] of [
      [[], 'REPO is missing'],
      [['a/b'], 'not a path'],
      [['a\\b'], 'not a path'],
      [['..'], 'not a path'],
      [['.'], 'not a path'],
      [['absent'], 'is not a git repository'],
      [['plain'], 'is not a git repository'],
    ] as const) {
      const { code, lines } = await consumerCheck([...argv])
      expect(code).toBe(1)
      expect(lines).toEqual([expect.stringContaining(reason)])
    }
    expect(() => serverRepo(sources, '../sources')).toThrow('not a path')
  })

  test('refuses a PKG outside the repo', async () => {
    const { name } = await server('outside')
    for (const pkg of ['..', '../elsewhere', 'apps/../../elsewhere', '/tmp']) {
      const { code, lines } = await consumerCheck([name, pkg])
      expect(code).toBe(1)
      expect(lines).toEqual([expect.stringContaining('PKG must be a directory inside the repo')])
    }
  })
})

describe('onSignals', () => {
  test('aborts with the signal name and detaches every listener', () => {
    const source = new EventEmitter()
    const controller = new AbortController()
    const detach = onSignals(controller, source)
    source.emit('SIGHUP')
    expect(controller.signal.reason).toBe('SIGHUP')
    detach()
    expect(source.eventNames()).toEqual([])
  })
})
