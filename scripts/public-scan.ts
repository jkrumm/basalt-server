/**
 * This repo's public scan, from the workspace source. The factory's plan check runs this path.
 */
import { main } from '../packages/basalt-config/src/public-scan.ts'

process.exit(await main(Bun.argv.slice(2)))
