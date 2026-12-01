#!/usr/bin/env bun
/** The `basalt-server` bin. */
import { run } from './doctor/index.ts'

const { code, stdout, stderr } = await run(Bun.argv.slice(2))
for (const line of stdout) console.log(line)
for (const line of stderr) console.error(line)
process.exitCode = code
