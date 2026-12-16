import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(import.meta.dir, '..')

// What an agent loads on each turn: a root file at most 12,000 bytes, a nested one at most 8,000.
const BUDGETS = [
  { file: 'AGENTS.md', limit: 12_000 },
  { file: 'packages/server/AGENTS.md', limit: 8_000 },
] as const

const VERSION = /\d+\.\d+\.\d+/
const NO_VERSION_NEEDED = (heading: string) =>
  heading === 'Adopting 1.0' || heading.startsWith('Unreleased: ')

describe('doc budget', () => {
  for (const { file, limit } of BUDGETS) {
    test(`${file} stays within ${limit} bytes`, () => {
      const size = Buffer.byteLength(readFileSync(resolve(root, file), 'utf8'))
      expect(size, `${file} is ${size} bytes, the limit is ${limit}`).toBeLessThanOrEqual(limit)
    })
  }

  test('every section heading of MIGRATING.md names a version', () => {
    const headings = readFileSync(resolve(root, 'MIGRATING.md'), 'utf8')
      .split('\n')
      .filter((line) => line.startsWith('## '))
      .map((line) => line.slice(3).trim())
    const unversioned = headings.filter(
      (heading) => !VERSION.test(heading) && !NO_VERSION_NEEDED(heading),
    )
    expect(
      unversioned,
      `MIGRATING.md headings without a version (name the release, or start with "Unreleased: "): ${unversioned.join('; ')}`,
    ).toEqual([])
  })
})
