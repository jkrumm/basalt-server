import { expect, test } from 'bun:test'

test('the tokens module imports only node:crypto, so a server on an older Elysia can take it', async () => {
  const source = await Bun.file(new URL('../src/tokens.ts', import.meta.url)).text()
  const imports = new Bun.Transpiler({ loader: 'ts' }).scanImports(source).map(({ path }) => path)
  expect(imports).toEqual(['node:crypto'])
})
