/**
 * Builds the AOT entry with Elysia's plugin and prints the outcome as one JSON line. A process of its own: the plugin
 * finds Elysia from the working directory, which is the app's, and its dry run imports the entry.
 */
import { aot } from 'elysia/plugin/aot/bun'

const [entry = '', outdir = ''] = process.argv.slice(2)
const result = await Bun.build({
  entrypoints: [entry],
  outdir,
  target: 'bun',
  plugins: [aot(entry)],
})
process.stdout.write(
  `${JSON.stringify({ success: result.success, logs: result.logs.map((log) => String(log)) })}\n`,
)
