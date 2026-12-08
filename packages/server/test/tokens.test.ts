import { expect, test } from 'bun:test'

import { matchToken, parseTokens } from '../src/tokens.ts'

test('the tokens module imports only node:crypto, so a server on an older Elysia can take it', async () => {
  const source = await Bun.file(new URL('../src/tokens.ts', import.meta.url)).text()
  const imports = new Bun.Transpiler({ loader: 'ts' }).scanImports(source).map(({ path }) => path)
  expect(imports).toEqual(['node:crypto'])
})

test('parses and matches named tokens with no Elysia in the module graph', () => {
  const token = 'a'.repeat(32)
  const tokens = parseTokens(`ci:${token}`)
  expect(matchToken(tokens, token)).toBe('ci')
  expect(matchToken(tokens, 'b'.repeat(32))).toBeUndefined()
})
