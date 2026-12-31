/**
 * Where the keys of a TOML file sit, so a key can be added or a comment read without rewriting the file. Values come
 * from Bun.TOML.parse; this only knows lines, table headers and where a value ends.
 */

export interface Entry {
  /** the full path of the key, or of the table for a header */
  path: string[]
  /** the table header the line stands under */
  table: string[]
  header: boolean
  /** the comment of the first line */
  comment: string
  /** offsets of the first line's start and of the end of the last line */
  start: number
  end: number
}

const TOKEN = /"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'[^'\n]*'|#[^\n]*/g
const PART = /"([^"]*)"|'([^']*)'|([\w-]+)/g

const parts = (key: string): string[] =>
  [...key.matchAll(PART)].map((found) => found[1] ?? found[2] ?? found[3] ?? '')

/** The source with comments and the inside of strings blanked; positions stay. */
export function mask(source: string): string {
  return source.replace(TOKEN, (token) => {
    const spaces = token.replace(/[^\n]/g, ' ')
    return token.startsWith('#') ? spaces : `"${spaces.slice(2)}"`
  })
}

export function scan(source: string): Entry[] {
  const bare = mask(source)
  const comments = [...source.matchAll(TOKEN)].filter((found) => found[0].startsWith('#'))
  const found: Entry[] = []
  let table: string[] = []
  let depth = 0
  let start = 0
  for (const line of bare.split('\n')) {
    const end = start + line.length
    const text = source.slice(start, end)
    const comment = comments.find((c) => c.index >= start && c.index < end)?.[0] ?? ''
    const last = found.at(-1)
    if (depth === 0) {
      const header = /^\s*\[/.test(line) ? /^\s*\[\[?([^\]]+)\]/.exec(text) : null
      const equals = line.indexOf('=')
      if (header?.[1]) {
        table = parts(header[1])
        found.push({ path: table, table, header: true, comment, start, end })
      } else if (equals !== -1) {
        const path = [...table, ...parts(text.slice(0, equals))]
        found.push({ path, table, header: false, comment, start, end })
      }
    } else if (last) last.end = end
    for (const char of line) {
      if (char === '[' || char === '{') depth++
      else if (char === ']' || char === '}') depth--
    }
    start = end + 1
  }
  return found
}

const same = (a: string[], b: string[]): boolean =>
  a.length === b.length && a.every((part, index) => part === b[index])

const within = (path: string[], prefix: string[]): boolean =>
  same(path.slice(0, prefix.length), prefix)

/** The entry that assigns a key, or the inline table that holds it. */
export function entry(source: string, path: string[]): Entry | undefined {
  // valid TOML assigns at most one of a key and the tables above it
  return scan(source).find((e) => !e.header && within(path, e.path))
}

const insert = (source: string, at: number, text: string): string =>
  source.slice(0, at) + text + source.slice(at)

/** The source with a missing key added; null where that cannot be done without editing a line. */
export function addKey(source: string, path: string[], value: string): string | null {
  const table = path.slice(0, -1)
  const entries = scan(source)
  const written = (keys: string[]) =>
    keys.map((key) => (/^[\w-]+$/.test(key) ? key : JSON.stringify(key))).join('.')
  // a top-level key goes before the first header
  if (table.length === 0) {
    const line = `${written(path)} = ${value}\n`
    const first = entries.find((e) => e.header)
    if (first) return insert(source, first.start, line)
    return `${source.trim() ? `${source.trimEnd()}\n` : ''}${line}`
  }
  const header = entries.findIndex((e) => e.header && same(e.path, table))
  if (header !== -1) {
    const next = entries.findIndex((e, index) => index > header && e.header)
    const last = entries[(next === -1 ? entries.length : next) - 1] as Entry
    return insert(source, last.end, `\n${written(path.slice(-1))} = ${value}`)
  }
  // an inline table holds it: a new line cannot add to that
  if (entries.some((e) => !e.header && within(table, e.path))) return null
  const dotted = entries.findLast(
    (e) => !e.header && within(e.path, table) && e.table.length < table.length,
  )
  if (dotted)
    return insert(source, dotted.end, `\n${written(path.slice(dotted.table.length))} = ${value}`)
  const before = source.trim() ? `${source.trimEnd()}\n\n` : ''
  return `${before}[${written(table)}]\n${written(path.slice(-1))} = ${value}\n`
}

/** The source with items added at the end of the array a key holds; null where the key holds none. */
export function addItems(source: string, path: string[], items: string[]): string | null {
  const found = scan(source).find((e) => !e.header && same(e.path, path))
  if (!found) return null
  const bare = mask(source)
  const close = bare.lastIndexOf(']', found.end)
  const open = bare.indexOf('[', found.start + bare.slice(found.start).indexOf('='))
  if (open === -1 || close < open) return null
  const last = bare.slice(0, close).trimEnd().length
  const comma = '[,'.includes(bare.charAt(last - 1)) ? '' : ','
  if (!source.slice(open, close).includes('\n'))
    return insert(
      source,
      last,
      `${comma}${comma || bare.charAt(last - 1) === ',' ? ' ' : ''}${items.join(', ')}`,
    )
  const lines = items.map((item) => `  ${item},\n`).join('')
  const line = source.lastIndexOf('\n', close) + 1
  // the bracket may share the last item's line: the items then go before the bracket, not before the line
  if (line <= last) return insert(source, last, `${comma}\n${lines}`)
  return insert(insert(source, line, lines), last, comma)
}
