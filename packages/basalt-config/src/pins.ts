/**
 * The pin compare: fails a repo whose lint, format or type tools differ from the versions this
 * package was tested with, which are its `toolPins`. They are no `peerDependencies`: a production install would pull the tools in
 * through every package that depends on this one.
 *
 * usage: bun node_modules/basalt-config/src/pins.ts [package.json]   (default: ./package.json)
 */
import { dirname, join, resolve } from 'node:path'

export type PinMismatch = {
  tool: string
  /** The version the base pins. */
  expected: string
  /** What the repo's package.json asks for. */
  declared: string | undefined
  /** What node_modules holds, seen from that package.json. */
  installed: string | undefined
}

const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies'] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The string entries of one object-valued field of a manifest. */
function entries(manifest: unknown, field: string): Record<string, string> {
  const section = isRecord(manifest) ? manifest[field] : undefined
  if (!isRecord(section)) return {}
  return Object.fromEntries(
    Object.entries(section).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  )
}

/** The version of `tool` that code in `from` resolves: the nearest node_modules on the way up. */
async function installedVersion(tool: string, from: string): Promise<string | undefined> {
  const manifest = Bun.file(join(from, 'node_modules', tool, 'package.json'))
  if (await manifest.exists()) {
    const json: unknown = await manifest.json()
    return isRecord(json) && typeof json['version'] === 'string' ? json['version'] : undefined
  }
  const parent = dirname(from)
  return parent === from ? undefined : installedVersion(tool, parent)
}

const OWN_MANIFEST = join(import.meta.dir, '..', 'package.json')

/**
 * Every tool whose pin the repo does not hold: absent from its dependencies, asked for in another
 * version or as a range, or installed in another version. A `catalog:` entry names no version, so
 * there the installed one decides.
 */
export async function comparePins(
  manifestPath: string,
  baseManifestPath: string = OWN_MANIFEST,
): Promise<PinMismatch[]> {
  const path = resolve(manifestPath)
  const manifest: unknown = await Bun.file(path).json()
  const declared: Record<string, string> = Object.assign(
    {},
    ...DEPENDENCY_FIELDS.map((field) => entries(manifest, field)),
  )
  const base: unknown = await Bun.file(baseManifestPath).json()
  const peers = Object.entries(entries(base, 'toolPins'))
  if (peers.length === 0) throw new Error(`${baseManifestPath}: no toolPins to compare`)

  const results = await Promise.all(
    peers.map(async ([tool, expected]): Promise<PinMismatch | undefined> => {
      const asked = declared[tool]
      const installed = await installedVersion(tool, dirname(path))
      const askedHolds = asked === expected || asked?.startsWith('catalog:') === true
      return askedHolds && installed === expected
        ? undefined
        : { tool, expected, declared: asked, installed }
    }),
  )
  return results.filter((result) => result !== undefined)
}

export function describeMismatch({ tool, expected, declared, installed }: PinMismatch): string {
  return `${tool}: basalt-config pins ${expected}, package.json asks for ${declared ?? 'nothing'}, ${installed ?? 'nothing'} is installed`
}

/** The command line: prints the verdict and returns the exit code. */
export async function main(argv: string[]): Promise<number> {
  const target = argv[0] ?? 'package.json'
  try {
    const mismatches = await comparePins(target)
    if (mismatches.length === 0) {
      console.log(`pin compare: ${target} holds the pins of basalt-config`)
      return 0
    }
    for (const mismatch of mismatches) console.error(describeMismatch(mismatch))
    return 1
  } catch (error) {
    console.error(`pin compare failed: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}

if (import.meta.main) process.exit(await main(Bun.argv.slice(2)))
