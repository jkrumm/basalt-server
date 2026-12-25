/**
 * The guard on git: a call that hangs is killed after its time, and the calls after it fail at once, so a hung
 * host costs one wait and not one per call.
 */
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { chmod, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { forgetHung, git, gitOrNull, lines } from '../../src/release/git.ts'

let dir = ''
let path = ''

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'git-test-'))
  path = process.env['PATH'] ?? ''
})
afterEach(() => {
  process.env['PATH'] = path
  forgetHung()
})
afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** A `git` that sleeps, first on the PATH. */
async function hangingGit(): Promise<void> {
  const shim = join(dir, 'git')
  await Bun.write(shim, '#!/bin/sh\nsleep 30\n')
  await chmod(shim, 0o755)
  process.env['PATH'] = `${dir}:${path}`
}

test('a hung call is killed after its time and says so', async () => {
  await hangingGit()
  const started = Date.now()
  expect(() => git(dir, ['status'], 300)).toThrow('git status took more than 300 ms')
  expect(Date.now() - started).toBeLessThan(10_000)
})

test('after a hung call the next ones throw without running git', async () => {
  await hangingGit()
  expect(() => git(dir, ['status'], 300)).toThrow('took more than 300 ms')
  const started = Date.now()
  expect(() => git(dir, ['log'], 300)).toThrow('git not run, an earlier call hung: git status')
  expect(Date.now() - started).toBeLessThan(200)
})

test('forgetting the hung call lets git run again', () => {
  expect(git(dir, ['--version'])).toMatch(/^git version /)
  expect(() => git(join(dir, 'missing'), ['status'])).toThrow('exited 128')
})

test('gitOrNull reads a failing call as null and a hung one as a throw', async () => {
  expect(gitOrNull(join(dir, 'missing'), ['status'])).toBeNull()
  expect(gitOrNull(dir, ['--version'])).toMatch(/^git version /)
  await hangingGit()
  expect(() => gitOrNull(dir, ['status'], 300)).toThrow('took more than 300 ms')
})

test('lines drops the empty ones', () => {
  expect(lines('a\n\nb\n')).toEqual(['a', 'b'])
})
