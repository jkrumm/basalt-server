import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { binTargets, directories, packTest, specifiers } from './pack-test.ts'

// Each case packs and installs, which takes seconds on a loaded host.
const TIMEOUT_MS = 60_000

let root: string
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'pack-fixture-'))
})
afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

async function fixture(name: string, exports: Record<string, string>): Promise<string> {
  const dir = join(root, name)
  const manifest = { name, version: '0.0.0', type: 'module', exports, files: ['src'] }
  await Bun.write(join(dir, 'package.json'), JSON.stringify(manifest))
  await Bun.write(join(dir, 'src/index.ts'), 'export const present = true\n')
  // On disk in the workspace, but outside `files`: the tarball lacks it.
  await Bun.write(join(dir, 'extra/index.ts'), 'export const unpacked = true\n')
  return dir
}

/** Why the pack test is red for this package; an empty string when it is green. */
const failure = (dir: string): Promise<string> =>
  packTest([dir]).then(
    () => '',
    (error: unknown) => String(error),
  )

describe('packTest', () => {
  test(
    'imports every subpath of a complete package',
    async () => {
      const dir = await fixture('complete', { '.': './src/index.ts', './again': './src/index.ts' })
      expect(await packTest([dir])).toEqual(['complete', 'complete/again'])
    },
    TIMEOUT_MS,
  )

  test(
    'is red when an export points at a file that does not exist',
    async () => {
      const dir = await fixture('absent', { '.': './src/index.ts', './gone': './src/gone.ts' })
      expect(await failure(dir)).toContain('absent/gone: ')
    },
    TIMEOUT_MS,
  )

  test(
    'is red when `files` leaves an exported file out of the tarball',
    async () => {
      const dir = await fixture('unpacked', {
        '.': './src/index.ts',
        './extra': './extra/index.ts',
      })
      expect(await failure(dir)).toContain('unpacked/extra: ')
    },
    TIMEOUT_MS,
  )
})

describe('packTest of the lint preset', () => {
  const packages = resolve(import.meta.dir, '../packages')

  test(
    'lints the fixtures with the preset and its base from the tarballs',
    async () => {
      const dirs = [join(packages, 'basalt-config'), join(packages, 'server')]
      expect(await packTest(dirs)).toContain('basalt-server/oxlint.json')
    },
    TIMEOUT_MS,
  )

  test(
    'is red when the installed preset does not find what it should',
    async () => {
      const dir = join(root, 'basalt-server')
      const manifest = {
        name: 'basalt-server',
        version: '0.0.0',
        exports: { './oxlint.json': './oxlint.json' },
        files: ['oxlint.json'],
      }
      await Bun.write(join(dir, 'package.json'), JSON.stringify(manifest))
      await Bun.write(join(dir, 'oxlint.json'), '{}')
      expect(await failure(dir)).toContain('basalt-server/oxlint.json from the tarball')
    },
    TIMEOUT_MS,
  )
})

describe('bin targets', () => {
  test('reads both forms of the bin field', () => {
    expect(binTargets({ name: 'a', bin: './src/cli.ts' })).toEqual(['./src/cli.ts'])
    expect(binTargets({ name: 'a', bin: { a: './src/a.ts', b: './src/b.ts' } })).toEqual([
      './src/a.ts',
      './src/b.ts',
    ])
    expect(binTargets({ name: 'a' })).toEqual([])
  })

  test(
    'is red when a bin target is not in the tarball',
    async () => {
      const dir = join(root, 'bin-absent')
      const manifest = {
        name: 'bin-absent',
        version: '0.0.0',
        type: 'module',
        exports: { '.': './src/index.ts' },
        bin: { 'bin-absent': './src/cli.ts' },
        files: ['src'],
      }
      await Bun.write(join(dir, 'package.json'), JSON.stringify(manifest))
      await Bun.write(join(dir, 'src/index.ts'), 'export const present = true\n')
      expect(await failure(dir)).toContain('lacks a bin target: bin-absent: bin ./src/cli.ts')
    },
    TIMEOUT_MS,
  )
})

describe('directories', () => {
  test('lists the subdirectories and skips a stray file', async () => {
    const parent = join(root, 'listing')
    await Bun.write(join(parent, '.DS_Store'), '')
    await Bun.write(join(parent, 'b/package.json'), '{}')
    await Bun.write(join(parent, 'a/package.json'), '{}')
    expect(await directories(parent)).toEqual([join(parent, 'a'), join(parent, 'b')])
  })
})

describe('specifiers', () => {
  test('reads the short forms as the root export', () => {
    expect(specifiers({ name: 'a', exports: './index.ts' })).toEqual(['a'])
    expect(specifiers({ name: 'a', exports: { import: './index.ts' } })).toEqual(['a'])
  })

  test('skips a subpath excluded with null', () => {
    expect(specifiers({ name: 'a', exports: { '.': './a.ts', './internal': null } })).toEqual(['a'])
  })

  test('refuses what it cannot prove', () => {
    expect(() => specifiers({ name: 'a' })).toThrow('no exports map')
    expect(() => specifiers({ name: 'a', exports: { './*': './src/*.ts' } })).toThrow('pattern')
  })
})
