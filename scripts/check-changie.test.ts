import { afterEach, beforeEach, expect, test } from 'bun:test'
import { chmod, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const SCRIPT = resolve(import.meta.dir, 'check-changie.sh')

let tmp: string
let repo: string

async function run(command: string[]) {
  const child = Bun.spawn(command, {
    cwd: repo,
    env: { PATH: `${join(tmp, 'bin')}:${process.env.PATH}`, HOME: tmp },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
  return { code, out }
}

async function git(...args: string[]) {
  const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.com']
  expect((await run(['git', ...identity, ...args])).code).toBe(0)
}

const pin = (version: string) =>
  Bun.write(join(repo, 'package.json'), `{ "devDependencies": { "changie": "${version}" } }\n`)

/** The stub changie fails, so exit 1 says it ran and exit 0 says it was left out. */
const check = async (base = 'base') => (await run(['bash', SCRIPT, base])).code

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'changie-test-'))
  repo = join(tmp, 'repo')
  await Bun.write(join(tmp, 'bin/bunx'), '#!/bin/sh\nexit 1\n')
  await chmod(join(tmp, 'bin/bunx'), 0o755)
  await Bun.write(join(repo, '.changie.yaml'), 'changesDir: .changes\n')
  await Bun.write(join(repo, '.changes/unreleased/.gitkeep'), '')
  await pin('1.0.0')
  await git('init', '-q')
  await git('add', '-A')
  await git('commit', '-qm', 'base')
  await git('branch', 'base')
})

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

test('leaves changie out while what it reads is as at the merge base', async () => {
  await Bun.write(join(repo, 'other.txt'), 'x')
  expect(await check()).toBe(0)
})

test.each(['.changes/unreleased/new.yaml', '.changie.yaml'])(
  'runs changie for a new or changed %s that is not committed',
  async (path) => {
    await Bun.write(join(repo, path), 'broken: [\n')
    expect(await check()).toBe(1)
  },
)

test('runs changie for a committed fragment and for a moved pin', async () => {
  await pin('1.0.1')
  expect(await check()).toBe(1)
  await pin('1.0.0')
  await Bun.write(join(repo, '.changes/unreleased/new.yaml'), 'body: x\n')
  await git('add', '-A')
  await git('commit', '-qm', 'fragment')
  expect(await check()).toBe(1)
})

test('runs changie when the base is missing', async () => {
  expect(await check('origin/master')).toBe(1)
})
