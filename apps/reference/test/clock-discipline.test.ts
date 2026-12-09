/**
 * A test of this app waits on a TestClock where time matters, and sleeps no more than a second on the wall's. The two
 * that cannot are the ones that measure Bun's own idle timer; they are named here, and any other long sleep fails.
 */
import { expect, test } from 'bun:test'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const TESTS = fileURLToPath(new URL('.', import.meta.url))
const LIMIT_MS = 1000
/** Bun's idle timeout is real time, and what these two assert is that it is lifted. */
const MEASURES_BUN = new Set(['stream.test.ts'])

async function sources(dir: string): Promise<string[]> {
  const found: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) found.push(...(await sources(path)))
    else if (entry.name.endsWith('.ts')) found.push(path)
  }
  return found
}

test('no test sleeps over a second on the wall clock, bar the two that measure Bun', async () => {
  const long: string[] = []
  for (const file of await sources(TESTS)) {
    if (file.endsWith('clock-discipline.test.ts')) continue
    const text = await readFile(file, 'utf8')
    for (const match of text.matchAll(/(?:Bun\.sleep|setTimeout)\([^)]*?(\d[\d_]*)\)/g)) {
      const ms = Number((match[1] ?? '0').replaceAll('_', ''))
      const name = file.slice(TESTS.length)
      if (ms > LIMIT_MS && !MEASURES_BUN.has(name)) long.push(`${name}: ${match[0]}`)
    }
  }
  expect(long).toEqual([])
})
