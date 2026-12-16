#!/usr/bin/env bun
/** The `basalt-server` bin: `init` generates a server, `doctor` checks one. */
import { dispatch } from './dispatch.ts'

const { code, stdout, stderr } = await dispatch(Bun.argv.slice(2))
for (const line of stdout) console.log(line)
for (const line of stderr) console.error(line)
process.exitCode = code
