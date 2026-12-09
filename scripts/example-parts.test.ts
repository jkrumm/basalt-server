import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { check, documented, importsOf, packageParts, run } from './example-parts.ts'

const page = (rows: string) => `| Part | File | Test |\n|-|-|-|\n${rows}\n`

async function fixture(files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), 'example-parts-'))
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true })
    await writeFile(join(root, path), text)
  }
  return root
}

test('reads the rows of the page: each part with its files and tests', () => {
  const rows = documented(
    page('| `a`, `b` | `src/x.ts` | `test/x.test.ts`, `test/y.test.ts` |\n| prose | no | no |'),
  )
  expect([...rows]).toEqual([
    ['a', { files: ['src/x.ts'], tests: ['test/x.test.ts', 'test/y.test.ts'] }],
    ['b', { files: ['src/x.ts'], tests: ['test/x.test.ts', 'test/y.test.ts'] }],
  ])
})

test('finds the names a file imports, by subpath, and ignores types', async () => {
  const root = await fixture({
    'src/a.ts': `import { one, type Two, three as renamed } from 'basalt-server/effect'\nimport type { Four } from 'basalt-server/elysia'\nimport {\n  five,\n} from 'basalt-server/test'\n`,
  })
  try {
    const used = await importsOf([root])
    expect([...(used.get('./effect')?.keys() ?? [])]).toEqual(['one', 'three'])
    expect(used.has('./elysia')).toBe(false)
    expect([...(used.get('./test')?.keys() ?? [])]).toEqual(['five'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('refuses an import it cannot see by name', async () => {
  const root = await fixture({ 'src/a.ts': `import * as all from 'basalt-server/effect'\n` })
  try {
    await expect(importsOf([root])).rejects.toThrow(/by name/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('names every part that is unused, undocumented, or documented against the files', async () => {
  const root = await fixture({ 'src/a.ts': '', 'test/a.test.ts': '' })
  try {
    const parts = { './effect': ['used', 'unused', 'undocumented', 'alias'], './elysia': ['alias'] }
    const same = { './effect:alias': ['./elysia:alias'], './elysia:alias': ['./effect:alias'] }
    const used = new Map([
      [
        './effect',
        new Map([
          ['used', ['apps/reference/src/b.ts']],
          ['undocumented', ['apps/reference/src/a.ts']],
        ]),
      ],
      ['./elysia', new Map([['alias', ['apps/reference/src/a.ts']]])],
    ])
    const markdown = page(
      [
        '| `used` | `src/a.ts` | `test/a.test.ts` |',
        '| `unused` | `src/a.ts` | `test/missing.test.ts` |',
        '| `alias` | `src/a.ts` | |',
      ].join('\n'),
    )
    expect(await check({ parts, same }, used, markdown, root)).toEqual([
      './effect:used: src/a.ts does not import it',
      './effect:unused: no file of apps/reference imports it',
      './effect:unused: test/missing.test.ts does not exist',
      './effect:undocumented: missing from docs/example.md',
      './effect:alias: docs/example.md names no test',
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('every value export of the package is a part, and re-exports are one part', async () => {
  const { parts, same } = await packageParts()
  expect(parts['./effect']).toContain('runner')
  expect(parts['./elysia']).toContain('matchToken')
  expect(same['./elysia:matchToken']).toEqual(['./tokens:matchToken'])
  expect(parts).not.toHaveProperty('./test/node')
})

test('the reference app uses and documents every part of the package', async () => {
  const lines: string[] = []
  expect([await run((text) => lines.push(text)), lines]).toEqual([0, []])
})
