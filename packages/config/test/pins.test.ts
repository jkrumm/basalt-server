import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { comparePins } from '../src/index.ts'
import { main } from '../src/pins.ts'
import manifest from '../package.json' with { type: 'json' }

const peers: Record<string, string> = manifest.peerDependencies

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
): Promise<string> {
  const dir = join(root, name)
  await Bun.write(join(dir, 'package.json'), JSON.stringify({ devDependencies: declared }))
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
    const path = await repo('matching', peers)
    expect(await comparePins(path)).toEqual([])
    expect((await run(path)).code).toBe(0)
  })

  test('is red for a repo whose oxlint differs, and names the tool and both versions', async () => {
    const path = await repo('behind', { ...peers, oxlint: '1.90.0' })
    const { code, output } = await run(path)
    expect(code).toBe(1)
    expect(output).toBe(
      `oxlint: basalt-config pins ${peers['oxlint']}, package.json asks for 1.90.0, 1.90.0 is installed`,
    )
  })

  test('is red for a range, a stale install and a missing tool', async () => {
    const { typescript: _, ...rest } = peers
    const path = await repo(
      'drifted',
      { ...rest, oxfmt: `^${peers['oxfmt']}` },
      { ...rest, oxlint: '1.90.0' },
    )
    const found = await comparePins(path)
    expect(found.map(({ tool }) => tool).toSorted()).toEqual(['oxfmt', 'oxlint', 'typescript'])
    expect((await run(path)).output).toContain('asks for nothing, nothing is installed')
  })

  test('judges a catalog entry by the installed version', async () => {
    const path = await repo('catalog', { ...peers, oxlint: 'catalog:' }, peers)
    expect(await comparePins(path)).toEqual([])
  })

  test('is red when the manifest cannot be read or the base pins nothing', async () => {
    expect((await run(join(root, 'absent.json'))).output).toContain('pin compare failed: ')
    const path = await repo('no-peers', {})
    const thrown = await comparePins(path, path).catch((error: unknown) => String(error))
    expect(thrown).toContain('no peerDependencies')
  })
})
