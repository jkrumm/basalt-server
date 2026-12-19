import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { comparePins } from '../src/index.ts'
import { main } from '../src/pins.ts'
import manifest from '../package.json' with { type: 'json' }

const peers: Record<string, string> = manifest.toolPins
/** What a repo that holds every pin declares: Bun is `@types/bun` here and `packageManager` below. */
const held: Record<string, string> = {
  oxlint: peers['oxlint'] ?? '',
  typescript: peers['typescript'] ?? '',
  '@types/bun': peers['bun'] ?? '',
}

let root: string
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'pins-fixture-'))
})
afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

/** A repo that declares `declared` and has `installed` in its node_modules. */
async function repo(
  name: string,
  declared: Record<string, string>,
  installed: Record<string, string> = declared,
  extra: Record<string, unknown> = { packageManager: `bun@${peers['bun']}` },
): Promise<string> {
  const dir = join(root, name)
  await Bun.write(
    join(dir, 'package.json'),
    JSON.stringify({ ...extra, devDependencies: declared }),
  )
  for (const [tool, version] of Object.entries(installed)) {
    await Bun.write(join(dir, 'node_modules', tool, 'package.json'), JSON.stringify({ version }))
  }
  return join(dir, 'package.json')
}

/** Runs the command line and returns its exit code and everything it printed. */
async function run(path: string): Promise<{ code: number; output: string }> {
  const lines: string[] = []
  const log = spyOn(console, 'log').mockImplementation((line) => void lines.push(String(line)))
  const error = spyOn(console, 'error').mockImplementation((line) => void lines.push(String(line)))
  try {
    return { code: await main([path]), output: lines.join('\n') }
  } finally {
    log.mockRestore()
    error.mockRestore()
  }
}

describe('the pin compare', () => {
  test('is green for a repo that matches', async () => {
    const path = await repo('matching', held)
    expect(await comparePins(path)).toEqual([])
    expect((await run(path)).code).toBe(0)
  })

  test('is red for a repo whose oxlint differs, and names the tool and both versions', async () => {
    const path = await repo('behind', { ...held, oxlint: '1.90.0' })
    const { code, output } = await run(path)
    expect(code).toBe(1)
    expect(output).toBe(
      `oxlint: basalt-config pins ${peers['oxlint']}, package.json asks for 1.90.0, 1.90.0 is installed`,
    )
  })

  test('is red for a range and a stale install of a declared tool', async () => {
    const path = await repo(
      'drifted',
      { ...held, typescript: `^${peers['typescript']}` },
      { ...held, oxlint: '1.90.0' },
    )
    const found = await comparePins(path)
    expect(found.map(({ tool }) => tool).toSorted()).toEqual(['oxlint', 'typescript'])
  })

  test('passes a repo without oxlint-tsgolint, oxfmt or any tool it does not declare', async () => {
    expect(Object.keys(peers).toSorted()).toEqual(['bun', 'oxlint', 'typescript'])
    const path = await repo('lean', { oxlint: peers['oxlint'] ?? '' })
    expect(await comparePins(path)).toEqual([])
    const none = await repo('none', {})
    expect(await comparePins(none)).toEqual([])
    expect((await run(none)).code).toBe(0)
  })

  test('is red for a declared tool that is not installed', async () => {
    const path = await repo('uninstalled', held, { ...held, oxlint: '1.90.0' })
    expect((await run(path)).output).toBe(
      `oxlint: basalt-config pins ${peers['oxlint']}, package.json asks for ${peers['oxlint']}, 1.90.0 is installed`,
    )
    const absent = await repo('absent-install', { oxlint: peers['oxlint'] ?? '' }, {})
    expect((await run(absent)).output).toContain('nothing is installed')
  })

  test('passes a repo that declares no Bun', async () => {
    const { ['@types/bun']: _, ...noBun } = held
    expect(
      await comparePins(await repo('no-bun', noBun, noBun, { packageManager: 'npm@10.0.0' })),
    ).toEqual([])
  })

  test('is red for a packageManager of another Bun, and names the pin', async () => {
    const path = await repo('old-bun', held, held, { packageManager: 'bun@1.4.5' })
    const { code, output } = await run(path)
    expect(code).toBe(1)
    expect(output).toBe(
      `packageManager: basalt-config pins bun ${peers['bun']}, package.json asks for bun@1.4.5`,
    )
  })

  test('takes a packageManager with a hash and judges a lone one without @types/bun', async () => {
    const hashed = await repo(
      'hashed',
      {},
      {},
      { packageManager: `bun@${peers['bun']}+sha512.abc` },
    )
    expect(await comparePins(hashed)).toEqual([])
    const old = await repo('lone', {}, {}, { packageManager: 'bun@1.4.5' })
    expect((await comparePins(old)).map(({ tool }) => tool)).toEqual(['packageManager'])
  })

  test('is red for @types/bun with no bun packageManager beside it', async () => {
    const path = await repo('types-alone', held, held, { packageManager: undefined })
    expect((await run(path)).output).toBe(
      `packageManager: basalt-config pins bun ${peers['bun']}, package.json asks for nothing`,
    )
  })

  test('is red for @types/bun of another version or a range', async () => {
    const stale = await repo('types-old', { ...held, '@types/bun': '1.4.5' })
    const range = await repo('types-range', { ...held, '@types/bun': `^${peers['bun']}` }, held)
    for (const path of [stale, range]) {
      expect((await comparePins(path)).map(({ tool }) => tool)).toEqual(['@types/bun'])
    }
    expect((await run(stale)).output).toBe(
      `@types/bun: basalt-config pins ${peers['bun']}, package.json asks for 1.4.5, 1.4.5 is installed`,
    )
  })

  test('judges a catalog entry by the installed version', async () => {
    const path = await repo('catalog', { ...held, oxlint: 'catalog:' }, held)
    expect(await comparePins(path)).toEqual([])
  })

  test('is red when the manifest cannot be read or the base pins nothing', async () => {
    expect((await run(join(root, 'absent.json'))).output).toContain('pin compare failed: ')
    const path = await repo('no-pins', {})
    const thrown = await comparePins(path, path).catch((error: unknown) => String(error))
    expect(thrown).toContain('no toolPins')
  })
})
