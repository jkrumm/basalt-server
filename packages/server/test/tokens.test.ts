import { expect, test } from 'bun:test'

import { matchToken, namedToken, parseTokens } from '../src/tokens.ts'

test('the tokens module imports only node:crypto, so a server on an older Elysia can take it', async () => {
  const source = await Bun.file(new URL('../src/tokens.ts', import.meta.url)).text()
  const imports = new Bun.Transpiler({ loader: 'ts' }).scanImports(source).map(({ path }) => path)
  expect(imports).toEqual(['node:crypto'])
})

test('namedToken digests a value as parseTokens does, with no rule on its name or length', () => {
  const token = 'x'.repeat(32)
  expect(parseTokens(`ci:${token}`)).toEqual([namedToken('ci', token)])
  expect(matchToken([namedToken('ci', 'short')], 'short')).toBe('ci')
})
