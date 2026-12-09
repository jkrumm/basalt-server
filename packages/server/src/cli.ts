#!/usr/bin/env bun
/** The `basalt-server` bin: `init` generates a server, `doctor` checks one. */
import { run } from './doctor/index.ts'
import { init } from './init/index.ts'

const [command, ...rest] = Bun.argv.slice(2)
const { code, stdout, stderr } =
  command === 'init' ? await init(rest) : await run(Bun.argv.slice(2))
for (const line of stdout) console.log(line)
for (const line of stderr) console.error(line)
process.exitCode = code
