/**
 * A test of this app waits on a TestClock where time matters, and sleeps no more than a second on the wall's. The one
 * that cannot is the one that measures Bun's own idle timer; it is named here, and any other long sleep fails.
 */
import { expect, test } from 'bun:test'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const TESTS = fileURLToPath(new URL('.', import.meta.url))
const LIMIT_MS = 1000
/** Bun's idle timeout is real time, and what this one asserts is that it is lifted. */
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

/**
 * The sleeps of a source with their delay in milliseconds: the last argument of `Bun.sleep` or `setTimeout`, when it is
 * a number. The call is read up to its own closing bracket, so a callback's brackets do not end it.
 */
function sleeps(text: string): { readonly call: string; readonly ms: number }[] {
  return [...text.matchAll(/(?:Bun\.sleep|setTimeout)\(/g)].flatMap((start) => {
    const from = start.index + start[0].length
    let depth = 1
    let end = from
    for (; end < text.length && depth > 0; end++) {
      if (text[end] === '(') depth++
      else if (text[end] === ')') depth--
    }
    const delay = /(?:^|,)\s*(\d[\d_]*)\s*,?\s*$/.exec(text.slice(from, end - 1))?.[1]
    if (delay === undefined) return []
    return [{ call: text.slice(start.index, end), ms: Number(delay.replaceAll('_', '')) }]
  })
}

test('the delay is read as the last argument, past an arrow callback', () => {
  const planted =
    'setTimeout(() => done(1), 5_000); Bun.sleep(20); setTimeout(\n  () => {},\n  3000,\n)'
  expect(sleeps(planted).map((sleep) => sleep.ms)).toEqual([5000, 20, 3000])
})

test('no test sleeps over a second on the wall clock, bar the one that measures Bun', async () => {
  const long: string[] = []
  for (const file of await sources(TESTS)) {
    if (file.endsWith('clock-discipline.test.ts')) continue
    const text = await readFile(file, 'utf8')
    for (const { call, ms } of sleeps(text)) {
      const name = file.slice(TESTS.length)
      if (ms > LIMIT_MS && !MEASURES_BUN.has(name)) long.push(`${name}: ${call}`)
    }
  }
  expect(long).toEqual([])
})
