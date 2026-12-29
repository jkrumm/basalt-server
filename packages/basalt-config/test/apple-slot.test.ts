import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { chmod, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const slot = resolve(import.meta.dir, '../src/apple/apple-slot.sh')

/** `factory slot run` as far as the wrapper depends on it: it logs the call, and a test can make every slot wait run out. */
const FACTORY = `#!/usr/bin/env bash
echo "$*" >>"$STUB/factory.log"
[[ -z "\${STUB_BUSY:-}" ]] || exit 75
shift 2
while [[ "$1" != -- ]]; do shift; done
shift
exec "$@"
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
