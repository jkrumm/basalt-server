/**
 * `basalt-server init <dir> [--name <name>]`: a new server, generated on the standard. It copies `template/` into a
 * directory that does not exist or is empty, fills in the name and the exact pins, and installs nothing: the next
 * step is `bun install` and `make check`. A template file's name ends in `.tpl`, so no tool of this repo reads it as
 * source and a dot file survives `npm pack`.
 */
import { mkdir, readdir, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'

export const USAGE = 'usage: basalt-server init <dir> [--name <name>]'
const NAME = /^[a-z][a-z0-9-]{0,62}$/
const PACKAGE = join(import.meta.dir, '..', '..')
/** Beside this package, as the lint preset finds it: in a checkout and under a consumer's node_modules. */
const BASE_PACKAGE = join(PACKAGE, '..', 'basalt-config')
const BASE_MANIFEST = join(BASE_PACKAGE, 'package.json')
const TEMPLATE = join(PACKAGE, 'template')

/**
 * Bun 1.5.0's types are younger than the seven-day cooldown of the generated bunfig until 2026-12-26, so the first
 * install names them as exempt, per command and never in the bunfig. Drop the flag after that date.
 */
const COOLDOWN_EXCLUDE = '--minimum-release-age-excludes=@types/bun,bun-types'

/**
 * Pins no package of this repo carries. `make check` holds each equal to the repo's own (`test/init.test.ts`), so a
 * move of the repo's pin is a move of the template's. Bun and `@types/bun` are no longer here: they come from
 * `basalt-config`'s `toolPins.bun`.
 */
export const FIXED_PINS = {
  zod: '4.6.7',
} as const

type Pins = Record<string, string>

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {}

/** The string entries of an object. */
const strings = (value: unknown): Pins =>
  Object.fromEntries(
    Object.entries(record(value)).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  )

/** The string entries of an object-valued field of a parsed manifest. */
const section = (manifest: unknown, field: string): Pins => strings(record(manifest)[field])

async function readJson(path: string): Promise<unknown> {
  return Bun.file(path).json()
}

/**
 * Every version the template names. The optional peers come from `versions.json`, the lint tools from the
 * first set of `effect-tools.json` (the Effect lint needs one set that works together), the compiler
 * and Bun with its types from `basalt-config`'s `toolPins`, the rest from this package's own manifest.
 */
export async function templatePins(): Promise<Pins> {
  if (!(await Bun.file(BASE_MANIFEST).exists())) {
    throw new Error('basalt-config, a peer of basalt-server, is not installed beside it')
  }
  const [own, versions, tools, base] = await Promise.all([
    readJson(join(PACKAGE, 'package.json')),
    readJson(join(PACKAGE, 'versions.json')),
    readJson(join(PACKAGE, 'effect-tools.json')),
    readJson(BASE_MANIFEST),
  ])
  const dependencies = section(own, 'dependencies')
  const devDependencies = section(own, 'devDependencies')
  const toolPins = section(base, 'toolPins')
  const version = record(own)['version']
  const sets: unknown = record(tools)['sets']
  const pins: Pins = {
    ...FIXED_PINS,
    ...strings(versions),
    ...strings(Array.isArray(sets) ? sets[0] : undefined),
    '@opentelemetry/api': dependencies['@opentelemetry/api'] ?? '',
    'exact-mirror': devDependencies['exact-mirror'] ?? '',
    'openapi-types': devDependencies['openapi-types'] ?? '',
    'basalt-config': devDependencies['basalt-config'] ?? '',
    'basalt-server': typeof version === 'string' ? version : '',
    typescript: toolPins['typescript'] ?? '',
    bun: toolPins['bun'] ?? '',
    '@types/bun': toolPins['bun'] ?? '',
  }
  for (const [name, version] of Object.entries(pins)) {
    if (version === '') throw new Error(`no version for ${name}`)
  }
  return pins
}

/** `{{name}}` and `{{pin:<package>}}`; a placeholder with no value is an error, not an empty string. */
export function fill(text: string, name: string, pins: Pins): string {
  return text.replace(/\{\{(name|pin:[^}]+)\}\}/g, (_match, key: string) => {
    if (key === 'name') return name
    const version = pins[key.slice('pin:'.length)]
    if (version === undefined)
      throw new Error(`the template asks for a pin that is not known: ${key}`)
    return version
  })
}

class Misuse extends Error {}

/** True when `dir` exists and holds anything; false when it does not exist or is empty. */
async function isOccupied(dir: string): Promise<boolean> {
  const info = await stat(dir).catch(() => undefined)
  if (info === undefined) return false
  if (!info.isDirectory()) return true
  return (await readdir(dir)).length > 0
}

export async function init(
  argv: string[],
): Promise<{ code: number; stdout: string[]; stderr: string[] }> {
  try {
    const positional: string[] = []
    let name: string | undefined
    for (let index = 0; index < argv.length; index++) {
      const arg = argv[index] ?? ''
      if (arg === '--name') {
        const value = argv[++index]
        if (value === undefined) throw new Misuse(`--name needs a value. ${USAGE}`)
        name = value
      } else if (arg.startsWith('-')) throw new Misuse(`${arg} is not an option. ${USAGE}`)
      else positional.push(arg)
    }
    const [target, ...extra] = positional
    if (target === undefined || extra.length > 0) throw new Misuse(USAGE)
    const dir = resolve(target)
    const chosen = name ?? basename(dir)
    if (!NAME.test(chosen)) {
      throw new Misuse(
        `the name "${chosen}" must be lowercase letters, digits and hyphens, starting with a letter`,
      )
    }
    if (await isOccupied(dir))
      throw new Misuse(`${target} is not empty: init writes into a new or empty directory`)

    const pins = await templatePins()
    const created: string[] = []
    for await (const path of new Bun.Glob('**/*.tpl').scan({ cwd: TEMPLATE, dot: true })) {
      const destination = join(dir, path.slice(0, -'.tpl'.length))
      await mkdir(dirname(destination), { recursive: true })
      await Bun.write(destination, fill(await Bun.file(join(TEMPLATE, path)).text(), chosen, pins))
      created.push(path.slice(0, -'.tpl'.length))
    }
    return {
      code: 0,
      stdout: [
        `${chosen}: ${created.length} files in ${target}`,
        `next: cd ${target} && bun install ${COOLDOWN_EXCLUDE} && make check`,
      ],
      stderr: [],
    }
  } catch (error) {
    const line = error instanceof Misuse ? error.message : String(error)
    return { code: 2, stdout: [], stderr: [`basalt-server init: ${line}`] }
  }
}
