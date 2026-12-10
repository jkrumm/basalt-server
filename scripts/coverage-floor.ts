/**
 * Names the files under the coverage floor after a red `bun test`. Bun's exit code stays the gate; this only says
 * which files. The floor is bunfig.toml's coverageThreshold; the figures are coverage/lcov.info's, per file.
 *
 * usage: bun scripts/coverage-floor.ts [repo-dir]   (default: the working directory)
 */
import { join } from 'node:path'

type Counter = 'linesFound' | 'linesHit' | 'functionsFound' | 'functionsHit'
export type Figures = { path: string } & Record<Counter, number>
export type Floor = { lines: number; functions: number }

const COUNTERS = new Map<string, Counter>([
  ['LF', 'linesFound'],
  ['LH', 'linesHit'],
  ['FNF', 'functionsFound'],
  ['FNH', 'functionsHit'],
])

/** One record per file: `SF:` names it, `LF` and `LH` count its lines, `FNF` and `FNH` its functions. */
export function parseLcov(text: string): Figures[] {
  const files: Figures[] = []
  let current: Figures | undefined
  for (const line of text.split('\n')) {
    const [key = '', ...rest] = line.split(':')
    const value = rest.join(':')
    if (key === 'SF') {
      current = { path: value, linesFound: 0, linesHit: 0, functionsFound: 0, functionsHit: 0 }
    } else if (key === 'end_of_record' && current) {
      files.push(current)
      current = undefined
    } else {
      const counter = COUNTERS.get(key)
      if (current && counter) current[counter] = Number(value)
    }
  }
  return files
}

function floorOf(bunfig: unknown): Floor | undefined {
  const threshold = (bunfig as { test?: { coverageThreshold?: Partial<Floor> } }).test
    ?.coverageThreshold
  if (typeof threshold?.lines !== 'number' || typeof threshold.functions !== 'number')
    return undefined
  return { lines: threshold.lines, functions: threshold.functions }
}

function missed(name: string, hit: number, found: number, floor: number): string[] {
  const share = found === 0 ? 1 : hit / found
  if (share >= floor) return []
  return [`${name} ${(share * 100).toFixed(2)}% (floor ${(floor * 100).toFixed(2)}%)`]
}

/** One line per file under either column's floor, naming each column it misses. */
export function underFloor(files: Figures[], floor: Floor): string[] {
  return files.flatMap((file) => {
    const reasons = [
      ...missed('lines', file.linesHit, file.linesFound, floor.lines),
      ...missed('functions', file.functionsHit, file.functionsFound, floor.functions),
    ]
    return reasons.length > 0 ? [`${file.path}: ${reasons.join(', ')}`] : []
  })
}

export async function main(args: readonly string[]): Promise<string> {
  const root = args[0] ?? process.cwd()
  const lcov = Bun.file(join(root, 'coverage', 'lcov.info'))
  if (!(await lcov.exists())) return 'coverage floor: no coverage/lcov.info, so no file to name'
  const floor = floorOf(Bun.TOML.parse(await Bun.file(join(root, 'bunfig.toml')).text()))
  if (!floor) return 'coverage floor: bunfig.toml sets no coverageThreshold'
  const under = underFloor(parseLcov(await lcov.text()), floor)
  if (under.length === 0) return 'coverage floor: no file under it'
  return ['coverage floor: these files are under it', ...under.map((line) => `  ${line}`)].join(
    '\n',
  )
}

if (import.meta.main) console.log(await main(Bun.argv.slice(2)))
