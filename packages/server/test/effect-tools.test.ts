import { expect, test } from 'bun:test'

const read = async (path: string): Promise<Record<string, unknown>> =>
  (await Bun.file(new URL(path, import.meta.url)).json()) as Record<string, unknown>

/** One source for the lint version: a server on the current basalt-config passes its pin check and doctor. */
test("the first set of effect-tools.json holds the oxlint of basalt-config's toolPins and the oxlint-tsgolint of the root", async () => {
  const sets = (await read('../effect-tools.json'))['sets'] as Array<Record<string, string>>
  const pins = (await read('../../basalt-config/package.json'))['toolPins'] as Record<
    string,
    string
  >
  const root = (await read('../../../package.json'))['devDependencies'] as Record<string, string>
  expect(sets[0]?.['oxlint']).toBe(pins['oxlint'])
  expect(pins['oxlint-tsgolint']).toBeUndefined()
  expect(sets[0]?.['oxlint-tsgolint']).toBe(root['oxlint-tsgolint'])
})
