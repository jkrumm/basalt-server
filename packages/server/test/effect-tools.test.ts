import { expect, test } from 'bun:test'

const read = async (path: string): Promise<Record<string, unknown>> =>
  (await Bun.file(new URL(path, import.meta.url)).json()) as Record<string, unknown>

/** One source for the lint tool versions: a server on the current basalt-config passes its pin check and doctor. */
test("the first set of effect-tools.json holds the oxlint and oxlint-tsgolint of basalt-config's toolPins", async () => {
  const sets = (await read('../effect-tools.json'))['sets'] as Array<Record<string, string>>
  const pins = (await read('../../basalt-config/package.json'))['toolPins'] as Record<
    string,
    string
  >
  expect(sets[0]?.['oxlint']).toBe(pins['oxlint'])
  expect(sets[0]?.['oxlint-tsgolint']).toBe(pins['oxlint-tsgolint'])
})
