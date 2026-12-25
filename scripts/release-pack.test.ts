/** The publish pack (scripts/release-pack.sh) in a throwaway repo; the release itself is tested in basalt-config. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { git } from '../packages/basalt-config/src/release/git.ts'

const TIMEOUT_MS = 60_000

let root = ''
let work = ''

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'release-pack-test-'))
  work = join(root, 'work')
  await mkdir(work)
  git(work, ['init', '-q', '-b', 'master'])
  git(work, ['config', 'user.email', 'test@example.com'])
  git(work, ['config', 'user.name', 'test'])
  await cp(join(import.meta.dir, 'release-pack.sh'), join(work, 'scripts/release-pack.sh'))
  const files = {
    'packages/basalt-config/package.json':
      '{ "name": "basalt-config", "version": "0.0.0", "files": ["index.js"] }\n',
    'packages/basalt-config/index.js': 'export {}\n',
    'packages/server/package.json': '{ "name": "basalt-server", "private": true }\n',
  }
  for (const [path, content] of Object.entries(files)) await Bun.write(join(work, path), content)
  git(work, ['add', '-A'])
  git(work, ['commit', '-qm', 'feat: base'])
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

async function pack(tag: string) {
  const out = await mkdtemp(join(root, 'pack-'))
  const child = Bun.spawn(['bash', 'scripts/release-pack.sh', tag, out], {
    cwd: work,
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
