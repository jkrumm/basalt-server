import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { chmod, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const slot = resolve(import.meta.dir, '../src/apple/apple-slot.sh')

/** `factory slot run` as far as the wrapper depends on it: it logs the call, and a test can make every slot wait run out. */
const FACTORY = `#!/usr/bin/env bash
echo "$*" >>"$STUB/factory.log"
[[ -z "\${STUB_BUSY:-}" ]] || exit 75
# What happens while this call waits for its slot: a test leaves a script here, run once.
if [[ -f "$STUB/while-waiting" ]]; then
  mv "$STUB/while-waiting" "$STUB/waited"
  env -u BASALT_APPLE_MEMO -u BASALT_APPLE_RECHECK -u BASALT_APPLE_SLOT bash "$STUB/waited" >/dev/null 2>&1
fi
shift 2
while [[ "$1" != -- ]]; do shift; done
shift
"$@"
code=$?
# What the next holder of the slot would find, as this one gives it up.
[[ -z "\${STUB_RELEASE:-}" ]] || ls "$HOME/.local/state/basalt-apple-slot/red" >"$STUB/at-release.log"
exit "$code"
`
const XCRUN = `#!/bin/sh
echo "$*" >>"$STUB/xcrun.log"
[ "$1" != -f ] || echo "$STUB/real-xcodebuild"
`
const SYSCTL = '#!/bin/sh\ncat "$STUB/pressure" 2>/dev/null || echo 1\n'
const XCODEBUILD = '#!/bin/sh\necho "$*" >>"$STUB/xcodebuild.log"\n'

let root = ''

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'apple-slot-'))
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

async function executable(path: string, text: string): Promise<void> {
  await Bun.write(path, text)
  await chmod(path, 0o755)
}

/** A host of its own: stubs on PATH, a repository named `demo` as the working directory, no real slot or Apple tool. */
async function host({ factory = true } = {}) {
  const dir = await mkdtemp(join(root, 'host-'))
  const stub = join(dir, 'stub')
  const repo = join(dir, 'demo')
  await mkdir(repo, { recursive: true })
  await executable(join(stub, 'xcrun'), XCRUN)
  await executable(join(stub, 'sysctl'), SYSCTL)
  await executable(join(stub, 'real-xcodebuild'), XCODEBUILD)
  if (factory) await executable(join(stub, 'factory'), FACTORY)
  await Bun.$`git init -q`.cwd(repo)
  const env = { PATH: `${stub}:/usr/bin:/bin:/usr/sbin`, HOME: dir, STUB: stub }
  const run = async (args: string[], extra: Record<string, string> = {}, bin = slot) => {
    const proc = Bun.spawn([bin, ...args], {
      cwd: repo,
      env: { ...env, ...extra },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    return { stdout: stdout.trim(), stderr, code }
  }
  const log = async (name: string): Promise<string[]> => {
    const file = Bun.file(join(stub, `${name}.log`))
    return (await file.exists()) ? (await file.text()).trim().split('\n') : []
  }
  return { dir, stub, repo, run, log }
}

async function until(what: () => Promise<boolean>): Promise<void> {
  for (let tries = 0; tries < 400; tries += 1) {
    if (await what()) return
    await Bun.sleep(50)
  }
  throw new Error('timed out')
}

describe('basalt-apple-slot', () => {
  test('asks for the apple class under the repository name, again on a green tree', async () => {
    const { run, log } = await host()
    const { code, stdout } = await run(['echo', 'ran'])
    expect({ code, stdout }).toEqual({ code: 0, stdout: 'ran' })
    expect((await log('factory'))[0]).toStartWith('slot run --again --name demo-apple -- ')
    expect(await log('factory')).toHaveLength(1)
  })

  test('takes a step name ending in -apple and hands on the exit code', async () => {
    const { run, log } = await host()
    expect((await run(['--name', 'demo-shots-apple', 'sh', '-c', 'exit 7'])).code).toBe(7)
    expect((await log('factory'))[0]).toStartWith('slot run --again --name demo-shots-apple -- ')
  })

  test('refuses a name without -apple and runs nothing', async () => {
    const { run, log, repo } = await host()
    for (const mode of [[], ['--sim'], ['--alone']]) {
      const { code, stderr } = await run([...mode, '--name', 'demo-shots', 'touch', 'ran'])
      expect(code).toBe(2)
      expect(stderr).toContain('does not end in -apple')
    }
    expect(await log('factory')).toEqual([])
    expect(await Bun.file(join(repo, 'ran')).exists()).toBe(false)
  })

  test('--build takes a --mac slot of its own name, again, and no apple class', async () => {
    const { run, log } = await host()
    expect((await run(['--build', 'true'])).code).toBe(0)
    expect((await run(['--build', '--name', 'demo-lint', 'true'])).code).toBe(0)
    expect(await log('factory')).toEqual([
      'slot run --mac --again --name demo-build -- true',
      'slot run --mac --again --name demo-lint -- true',
    ])
  })

  test('a step inside a step runs bare', async () => {
    const { run, log } = await host()
    expect((await run([slot, 'true'])).code).toBe(0)
    expect(await log('factory')).toHaveLength(1)
  })

  test('passes 75 through and runs nothing when no slot comes free', async () => {
    const { run, repo } = await host()
    for (const mode of [[], ['--build'], ['--sim']]) {
      expect((await run([...mode, 'touch', 'ran'], { STUB_BUSY: '1' })).code).toBe(75)
    }
    expect(await Bun.file(join(repo, 'ran')).exists()).toBe(false)
  })

  test('runs the bare command where there is no factory', async () => {
    const { run } = await host({ factory: false })
    expect((await run(['echo', 'bare'])).stdout).toBe('bare')
    expect((await run(['--build', 'sh', '-c', 'exit 3'])).code).toBe(3)
    expect((await run(['--sim', 'echo', 'sim'])).stdout).toBe('sim')
  })

  test('finds the xcodebuild shim through a symlink, as an installed bin is one', async () => {
    const { run, dir } = await host()
    const bin = join(dir, 'node_modules/.bin/basalt-apple-slot')
    await mkdir(join(bin, '..'), { recursive: true })
    await symlink(slot, bin)
    const { stdout } = await run(['sh', '-c', 'command -v xcodebuild'], {}, bin)
    expect(stdout).toBe(resolve(slot, '../xcode-shim/xcodebuild'))
  })

  test('adds -jobs once to a build, a nested step included', async () => {
    const { run, log } = await host()
    await run(['xcodebuild', '-scheme', 'A', 'build'])
    await run([slot, 'xcodebuild', 'test'])
    await run(['xcodebuild', '-jobs', '8', 'build'])
    await run(['xcodebuild', '-version'])
    await run(['xcodebuild', 'build'], { APPLE_JOBS: '0' })
    expect(await log('xcodebuild')).toEqual([
      '-jobs 4 -scheme A build',
      '-jobs 4 -collect-test-diagnostics never test',
      '-jobs 8 build',
      '-version',
      'build',
    ])
  })

  test('caps cargo and CMake, and keeps what the caller set', async () => {
    const { run } = await host()
    const echo = ['sh', '-c', 'echo "$CARGO_BUILD_JOBS $CMAKE_BUILD_PARALLEL_LEVEL"']
    expect((await run(echo)).stdout).toBe('4 4')
    expect((await run(echo, { CARGO_BUILD_JOBS: '7' })).stdout).toBe('7 4')
  })

  test(
    '--sim leaves the simulator up and shuts it down late, from one state file per host',
    { timeout: 30_000 },
    async () => {
      const { run, log, dir } = await host()
      const state = () => Bun.file(join(dir, '.local/state/basalt-apple-slot/sim-off')).exists()
      // The quiet time leaves room to look before the shutdown on a loaded host.
      const quiet = { APPLE_SIM_QUIET: '5', APPLE_SIM_POLL: '0.1' }
      expect((await run(['--sim', 'true'], quiet)).code).toBe(0)
      expect(await log('xcrun')).toEqual(['simctl bootstatus iPhone 17 -b'])
      expect(await state()).toBe(true)
      await until(async () => !(await state()))
      expect(await log('xcrun')).toContain('simctl shutdown all')
      expect(await log('factory')).toContainEqual(
        expect.stringContaining('slot run --again --name demo-apple -- sh -c'),
      )
    },
  )

  test('a bare step under memory pressure and --alone shut a pending simulator down first', async () => {
    const { run, log, stub } = await host()
    const late = { APPLE_SIM_QUIET: '60', APPLE_SIM_PRESSURE_QUIET: '60', APPLE_SIM_POLL: '0.1' }
    const offs = async () => (await log('xcrun')).filter((line) => line === 'simctl shutdown all')
    await run(['--sim', 'true'], late)
    await run(['true'])
    expect(await offs()).toHaveLength(0)
    await Bun.write(join(stub, 'pressure'), '2\n')
    await run(['true'])
    expect(await offs()).toHaveLength(1)
    await Bun.write(join(stub, 'pressure'), '1\n')
    await run(['--sim', 'true'], late)
    await run(['--alone', 'true'])
    expect(await offs()).toHaveLength(2)
    expect((await run(['--alone', '--sim', 'true'])).code).toBe(2)
  })
})

describe('basalt-apple-slot in a factory session', () => {
  const lead = { FACTORY_ROLE: 'lead' }
  /** Red, and one line in `runs` for every time the command really started. */
  const red = (code = 1) => [
    'sh',
    '-c',
    `echo x >>"$STUB/runs.log"; echo out; echo err >&2; exit ${code}`,
  ]

  test(
    'refuses the same red step on the same files, before any slot, and keeps the index',
    { timeout: 30_000 },
    async () => {
      const { run, log, repo, dir } = await host()
      await Bun.write(join(repo, 'a.swift'), 'a')
      await Bun.$`git add a.swift`.cwd(repo)
      const index = async () =>
        new Uint8Array(await Bun.file(join(repo, '.git/index')).arrayBuffer())
      const before = await index()
      await Bun.write(join(repo, 'b.swift'), 'untracked')

      const first = await run(red(), lead)
      expect({ code: first.code, stdout: first.stdout }).toEqual({ code: 1, stdout: 'out\nerr' })
      const second = await run(red(), lead)
      expect(second.code).toBe(76)
      expect(second.stderr).toMatch(/exit 1, \d{4}-\d\d-\d\d \d\d:\d\d/)
      expect(second.stderr).toContain('out\nerr')
      expect(second.stderr).toContain(join(dir, '.local/state/basalt-apple-slot/red/'))
      expect(await log('runs')).toHaveLength(1)
      expect(await log('factory')).toHaveLength(1)
      expect(await index()).toEqual(before)
    },
  )

  test(
    'runs again on a changed file, a new one, another command, mode or folder',
    { timeout: 30_000 },
    async () => {
      const { run, log, repo } = await host()
      await Bun.write(join(repo, 'a.swift'), 'a')
      await run(red(), lead)
      await Bun.write(join(repo, 'a.swift'), 'b')
      expect((await run(red(), lead)).code).toBe(1)
      await Bun.write(join(repo, 'new.swift'), 'n')
      expect((await run(red(), lead)).code).toBe(1)
      expect((await run(red(2), lead)).code).toBe(2)
      expect((await run(['--build', ...red()], lead)).code).toBe(1)
      await mkdir(join(repo, 'sub'))
      await Bun.write(join(repo, 'sub/keep'), '')
      expect((await run(red(), lead)).code).toBe(1)
      const inSub = Bun.spawn([slot, ...red()], {
        cwd: join(repo, 'sub'),
        env: {
          PATH: '/usr/bin:/bin',
          HOME: join(repo, '..'),
          STUB: join(repo, '../stub'),
          ...lead,
        },
        stdout: 'ignore',
        stderr: 'ignore',
      })
      expect(await inSub.exited).toBe(1)
      expect(await log('runs')).toHaveLength(7)
    },
  )

  test(
    'does not remember an exit that says nothing about the files',
    { timeout: 30_000 },
    async () => {
      const { run, log } = await host()
      for (const code of [70, 74, 75, 127, 143]) {
        expect((await run(red(code), lead)).code).toBe(code)
        expect((await run(red(code), lead)).code).toBe(code)
      }
      expect(await log('runs')).toHaveLength(10)
    },
  )

  test(
    'BASALT_APPLE_RERUN and --alone run anyway, and a green run forgets the red one',
    { timeout: 30_000 },
    async () => {
      const { run, log, stub } = await host()
      const flaky = ['sh', '-c', 'echo x >>"$STUB/runs.log"; test -e "$STUB/green"']
      await run(flaky, lead)
      expect((await run(flaky, { ...lead, BASALT_APPLE_RERUN: '1' })).code).toBe(1)
      expect((await run(['--alone', ...flaky], lead)).code).toBe(1)
      expect((await run(['--alone', ...flaky], lead)).code).toBe(1)
      await Bun.write(join(stub, 'green'), '')
      expect((await run(flaky, { ...lead, BASALT_APPLE_RERUN: '1' })).code).toBe(0)
      expect((await run(flaky, lead)).code).toBe(0)
      expect(await log('runs')).toHaveLength(6)
    },
  )

  test('a nested step writes no memo of its own', { timeout: 30_000 }, async () => {
    const { run, dir } = await host()
    for (const mode of [[], ['--build']]) await run([...mode, slot, ...red()], lead)
    const memos = await Array.fromAsync(
      new Bun.Glob('*.rc').scan(join(dir, '.local/state/basalt-apple-slot/red')),
    )
    expect(memos).toHaveLength(2)
  })

  test(
    'refuses a run whose twin ended red while it waited for the slot',
    { timeout: 30_000 },
    async () => {
      const { run, log, stub, dir } = await host()
      const step = ['sh', '-c', 'echo x >>"$STUB/runs.log"; exit 1']
      for (const mode of [[], ['--build']]) {
        const words = [slot, ...mode, ...step].map((word) => `'${word}'`).join(' ')
        await Bun.write(join(stub, 'while-waiting'), `FACTORY_ROLE=lead ${words}\n`)
        expect((await run([...mode, ...step], lead)).code).toBe(76)
        expect((await run([...mode, ...step], lead)).code).toBe(76)
      }
      expect(await log('runs')).toHaveLength(2)
      const memos = await Array.fromAsync(
        new Bun.Glob('*.rc').scan(join(dir, '.local/state/basalt-apple-slot/red')),
      )
      expect(memos).toHaveLength(2)
    },
  )

  test(
    'writes the memo before the slot is free, a --sim step included',
    { timeout: 30_000 },
    async () => {
      const { run, log } = await host()
      const memos = async () => (await log('at-release')).filter((name) => name.endsWith('.rc'))
      let count = 0
      for (const mode of [[], ['--build'], ['--sim']]) {
        expect((await run([...mode, ...red()], { ...lead, STUB_RELEASE: '1' })).code).toBe(1)
        count += 1
        expect(await memos()).toHaveLength(count)
      }
    },
  )

  test(
    'runs every time without FACTORY_ROLE, on CI and where the state cannot be written',
    { timeout: 30_000 },
    async () => {
      const { run, log, dir } = await host()
      const blocked = join(dir, 'file')
      await Bun.write(blocked, '')
      for (const env of [
        {},
        { ...lead, CI: 'true' },
        { ...lead, XDG_STATE_HOME: blocked },
      ] as Record<string, string>[]) {
        expect((await run(red(), env)).code).toBe(1)
        expect((await run(red(), env)).code).toBe(1)
      }
      expect(await log('runs')).toHaveLength(6)
    },
  )
})
