/** What the `basalt-server` bin does with its arguments: the output and the exit code, with nothing printed. */
import { run, USAGE as DOCTOR_USAGE } from './doctor/index.ts'
import { init, USAGE as INIT_USAGE } from './init/index.ts'

type Outcome = { code: number; stdout: string[]; stderr: string[] }

const PREFIX = 'usage: '
const strip = (usage: string) => usage.slice(PREFIX.length + 'basalt-server '.length)

/** One usage for the bin, naming both verbs. */
export const USAGE = [
  'usage: basalt-server <command> [options]',
  '',
  'commands:',
  `  ${strip(INIT_USAGE)}    generate a new server`,
  `  ${strip(DOCTOR_USAGE)}    check a server against the standard`,
  '',
  'basalt-server <command> --help prints the usage of one command.',
]

const isHelp = (arg: string) => arg === '--help' || arg === '-h'

/** `basalt-server <argv>`: `--help` or `-h` exits 0, a bare call or an unknown command exits 2 with the usage. */
export async function dispatch(argv: string[]): Promise<Outcome> {
  const [command, ...rest] = argv
  if (command === undefined) return { code: 2, stdout: [], stderr: USAGE }
  if (isHelp(command)) return { code: 0, stdout: USAGE, stderr: [] }
  if (command !== 'init' && command !== 'doctor') {
    return { code: 2, stdout: [], stderr: [`basalt-server: unknown command ${command}`, ...USAGE] }
  }
  if (rest.some(isHelp)) {
    return { code: 0, stdout: [command === 'init' ? INIT_USAGE : DOCTOR_USAGE], stderr: [] }
  }
  return command === 'init' ? init(rest) : run(argv)
}
