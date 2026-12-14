/**
 * What a server's tsconfig and lint configs say in effect: JSON with comments, each `extends` chain resolved as tsc
 * and oxlint resolve it. It only reads files, and a chain entry it cannot read adds nothing.
 */
import { realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'

export const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {}

/** JSON with comments and trailing commas, undefined when it is neither. */
export function parseJsonc(text: string): unknown {
  // A string is matched first and kept, so a glob such as "src/**" is no comment.
  const json = text
    .replace(
      /("(?:\\.|[^"\\])*")|\/\/.*$|\/\*[\s\S]*?\*\//gm,
      (_, string: string | undefined) => string ?? '',
    )
    .replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (_, string: string | undefined) => string ?? '')
  try {
    return JSON.parse(json)
  } catch {
    return undefined
  }
}

const isFile = async (path: string) => (await stat(path).catch(() => undefined))?.isFile() === true

const readConfig = async (path: string) => record(parseJsonc(await Bun.file(path).text()))

const strings = (value: unknown): string[] =>
  [value].flat().filter((entry): entry is string => typeof entry === 'string')

const firstFile = async (paths: string[]): Promise<string | undefined> => {
  for (const path of paths) if (await isFile(path)) return path
  return undefined
}

/** The directories from `from` up to the root of the file system. */
function ancestors(from: string): string[] {
  const dirs = [resolve(from)]
  for (let dir = dirs[0] ?? '/'; dirname(dir) !== dir; dir = dirname(dir)) dirs.push(dirname(dir))
  return dirs
}

/** The file a tsconfig's `extends` names: a path, or a package through node_modules. */
async function tsconfigFile(specifier: string, from: string): Promise<string | undefined> {
  if (specifier.startsWith('.') || isAbsolute(specifier)) {
    const path = resolve(from, specifier)
    return firstFile([path, `${path}.json`])
  }
  const parts = specifier.split('/')
  const name = parts.slice(0, specifier.startsWith('@') ? 2 : 1).join('/')
  const subpath = ['.', ...parts.slice(name.split('/').length)].join('/')
  for (const dir of ancestors(from)) {
    const path = join(dir, 'node_modules', specifier)
    const found = await firstFile([path, `${path}.json`, join(path, 'tsconfig.json')])
    if (found !== undefined) return found
    const home = join(dir, 'node_modules', name)
    if (!(await isFile(join(home, 'package.json')))) continue
    const target = record((await readConfig(join(home, 'package.json')))['exports'])[subpath]
    if (typeof target === 'string') return firstFile([join(home, target)])
  }
  return undefined
}

/** A compiler option in effect, and the file of the chain that set it. */
export type Option = { value: unknown; file: string }

async function compilerOptions(
  path: string,
  parents: ReadonlySet<string>,
): Promise<Map<string, Option>> {
  const options = new Map<string, Option>()
  if (parents.has(path)) return options
  const config = await readConfig(path)
  const within = new Set(parents).add(path)
  for (const specifier of strings(config['extends'])) {
    const next = await tsconfigFile(specifier, dirname(await realpath(path)))
    if (next === undefined) continue
    for (const [key, option] of await compilerOptions(next, within)) options.set(key, option)
  }
  for (const [key, value] of Object.entries(record(config['compilerOptions']))) {
    options.set(key, { value, file: path })
  }
  return options
}

/** The effective compiler options of the nearest tsconfig.json at or above `dir`, undefined with none. */
export async function tsconfig(
  dir: string,
): Promise<{ file: string; options: Map<string, Option> } | undefined> {
  const file = await firstFile(ancestors(dir).map((each) => join(each, 'tsconfig.json')))
  return file === undefined ? undefined : { file, options: await compilerOptions(file, new Set()) }
}

export type Override = { files: string[]; excludeFiles: string[]; rules: Record<string, unknown> }
export type Lint = {
  /** every path the `extends` chain names, as the configs write it: a linked package keeps its own name */
  reaches: string[]
  rules: Record<string, unknown>
  overrides: Override[]
}

/** One spelling for a rule both oxlint and a config may write in several. */
const ruleName = (name: string) =>
  name
    .replace(/^eslint\//, '')
    .replace(
      /^(?:@typescript-eslint\/|typescript-eslint\/|typescript\/)?(?=(?:no-base-to-string|no-unsafe-type-assertion)$)/,
      'typescript/',
    )

const rulesOf = (value: unknown) =>
  Object.fromEntries(Object.entries(record(value)).map(([name, rule]) => [ruleName(name), rule]))

async function lintChain(named: string, path: string, parents: ReadonlySet<string>): Promise<Lint> {
  const lint: Lint = { reaches: [], rules: {}, overrides: [] }
  const real = await realpath(path).catch(() => undefined)
  if (real === undefined || parents.has(real)) return lint
  const config = await readConfig(real)
  const within = new Set(parents).add(real)
  for (const entry of strings(config['extends'])) {
    const name = join(dirname(named), entry)
    const next = await lintChain(name, resolve(dirname(real), entry), within)
    lint.reaches.push(name, ...next.reaches)
    Object.assign(lint.rules, next.rules)
    lint.overrides.push(...next.overrides)
  }
  Object.assign(lint.rules, rulesOf(config['rules']))
  for (const override of [config['overrides']].flat().map(record)) {
    lint.overrides.push({
      files: strings(override['files']),
      excludeFiles: strings(override['excludeFiles']),
      rules: rulesOf(override['rules']),
    })
  }
  return lint
}

/** The lint config `path` with its chain resolved. */
export const lintConfig = (path: string) => lintChain(path, path, new Set())

export type Severity = 'error' | 'warn' | 'off'

function severity(rule: unknown): Severity {
  const level: unknown = Array.isArray(rule) ? rule[0] : rule
  if (level === 'error' || level === 'deny' || level === 2) return 'error'
  return level === undefined || level === 'off' || level === 'allow' || level === 0 ? 'off' : 'warn'
}

/** An override's glob against a path relative to the config: one without a slash matches in every directory. */
function matches(patterns: string[], file: string): boolean {
  return patterns.some((pattern) => {
    const glob = pattern.replace(/^\.\//, '')
    return new Bun.Glob(glob.includes('/') ? glob : `**/${glob}`).match(file)
  })
}

/** A rule as it stands for one file: its severity, its options and the override that set it, if one did. */
export function ruleFor(
  lint: Lint,
  rule: string,
  file: string,
): { severity: Severity; value: unknown; override?: Override } {
  let value = lint.rules[rule]
  let override: Override | undefined
  for (const each of lint.overrides) {
    if (!(rule in each.rules)) continue
    if (!matches(each.files, file) || matches(each.excludeFiles, file)) continue
    override = each
    value = each.rules[rule]
  }
  return { severity: severity(value), value, ...(override ? { override } : {}) }
}
