/**
 * `db.query.summary` of a SQL text, as the OpenTelemetry database conventions define it: the operations and their
 * targets in the order they appear, `SELECT orders customers`. Keywords and identifiers only: a string or number literal
 * never reaches the summary, so a statement with its values written inline stays as safe as a parameterised one.
 */

type Token = { kind: 'word' | 'quoted' | 'string' | 'other' | 'punct'; text: string }

const MAX_LENGTH = 255

const WORD = /[\p{L}_][\p{L}\p{N}_$]*/uy
const NUMBER = /[0-9][0-9A-Za-z_.]*/y
const PARAM = /\$[0-9]+/y
const DOLLAR_TAG = /\$[\p{L}_]*\$/uy
const SPACE = /\s+/y

/** Whether the quote at `at` opens an escape string: an `E` right before it that no longer word holds. */
const isEscapeString = (text: string, at: number): boolean =>
  /[eE]/.test(text[at - 1] ?? '') && !/[\p{L}\p{N}_$]/u.test(text[at - 2] ?? '')

/** The tokens of a text: comments and blanks dropped, a literal one token whatever it holds. */
function tokenize(text: string): Token[] {
  const tokens: Token[] = []
  let at = 0
  const match = (pattern: RegExp): string | undefined => {
    pattern.lastIndex = at
    return pattern.exec(text)?.[0]
  }
  // The end of a literal opened at `at`, its closing quote doubled to stand for itself; in an escape string
  // (`E'...'`) a backslash also takes the next character.
  const quoted = (quote: string, escapes = false): string => {
    let end = at + 1
    while (end < text.length) {
      if (escapes && text[end] === '\\') end += 2
      else if (text[end] !== quote) end += 1
      else if (text[end + 1] === quote) end += 2
      else return text.slice(at, end + 1)
    }
    return text.slice(at)
  }
  while (at < text.length) {
    const char = text[at] as string
    const space = match(SPACE)
    if (space !== undefined) {
      at += space.length
      continue
    }
    if (text.startsWith('--', at)) {
      const end = text.indexOf('\n', at)
      at = end === -1 ? text.length : end + 1
      continue
    }
    if (text.startsWith('/*', at)) {
      // PostgreSQL nests block comments.
      let depth = 0
      do {
        if (text.startsWith('/*', at)) depth += 1
        else if (text.startsWith('*/', at)) depth -= 1
        at += text.startsWith('/*', at) || text.startsWith('*/', at) ? 2 : 1
      } while (depth > 0 && at < text.length)
      continue
    }
    let token: Token
    const param = match(PARAM)
    const tag = match(DOLLAR_TAG)
    const word = match(WORD)
    const number = match(NUMBER)
    if (char === "'") token = { kind: 'string', text: quoted(char, isEscapeString(text, at)) }
    else if (char === '"' || char === '`') token = { kind: 'quoted', text: quoted(char) }
    else if (param !== undefined) token = { kind: 'other', text: param }
    else if (tag !== undefined) {
      const end = text.indexOf(tag, at + tag.length)
      token = { kind: 'string', text: text.slice(at, end === -1 ? text.length : end + tag.length) }
    } else if (word !== undefined) token = { kind: 'word', text: word }
    else if (number !== undefined) token = { kind: 'other', text: number }
    else token = { kind: 'punct', text: char }
    tokens.push(token)
    at += token.text.length
  }
  return tokens
}

const OPERATIONS = new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE'])
/** Operations that only open a statement (or a parenthesised one): elsewhere the word means something else. */
const LEADING_OPERATIONS = new Set(['MERGE', 'CALL', 'WITH'])
/** The word before an operation keyword that is no operation: `FOR UPDATE`, `DO UPDATE SET`, `THEN DELETE` of a MERGE. */
const NOT_AN_OPERATION_AFTER = new Set(['DO', 'THEN', 'FOR', 'KEY'])
const TARGET_KEYWORDS = new Set(['FROM', 'JOIN', 'INTO', 'USING'])
const END_OF_FROM = new Set([
  'WHERE',
  'GROUP',
  'ORDER',
  'HAVING',
  'LIMIT',
  'OFFSET',
  'UNION',
  'INTERSECT',
  'EXCEPT',
  'RETURNING',
  'WINDOW',
  'FETCH',
  'FOR',
  'SET',
  'VALUES',
])
const MODIFIERS = new Set(['ONLY', 'LATERAL'])

/** A parenthesis group: `scanned` when it holds a statement or a join, not a call, a column list or a value list. */
type Group = { scanned: boolean; inFrom: boolean }

const upper = (token: Token | undefined): string | undefined =>
  token?.kind === 'word' ? token.text.toUpperCase() : undefined

/**
 * The summary of one statement, or `undefined` for a text with more than one statement or none. A text that is no
 * query (`SET`, `SHOW`, DDL) is its first keyword alone.
 */
export function sqlSummary(text: string): { summary: string; operation: string } | undefined {
  const tokens = tokenize(text)
  const firstWord = tokens.findIndex((token) => token.kind === 'word')
  const semicolon = tokens.findIndex((token) => token.kind === 'punct' && token.text === ';')
  if (firstWord === -1 || (semicolon !== -1 && semicolon < tokens.length - 1)) return undefined
  const first = upper(tokens[firstWord]) as string
  const known = OPERATIONS.has(first) || LEADING_OPERATIONS.has(first)

  const parts: string[] = []
  if (!known) parts.push(first)
  else {
    const groups: Group[] = [{ scanned: true, inFrom: false }]
    const top = (): Group => groups[groups.length - 1] as Group
    // Reads the name that starts at `at` (`schema.table`, `"a"."b"`), `end` after it; none for a call or a subquery.
    const name = (start: number, skipCall: boolean): { value?: string; end: number } => {
      let at = start
      while (MODIFIERS.has(upper(tokens[at]) ?? '')) at += 1
      const pieces: string[] = []
      for (;;) {
        const token = tokens[at]
        if (token === undefined || !['word', 'quoted', 'string'].includes(token.kind)) break
        pieces.push(token.text)
        at += 1
        const dot = tokens[at]
        const next = tokens[at + 1]
        if (dot?.text !== '.' || next === undefined || !['word', 'quoted'].includes(next.kind))
          break
        at += 1
      }
      const call = tokens[at]?.text === '('
      if (pieces.length === 0 || (skipCall && call)) return { end: at }
      return { value: pieces.join('.'), end: at }
    }
    for (let index = firstWord; index < tokens.length; index += 1) {
      const token = tokens[index] as Token
      const word = upper(token)
      const before = upper(tokens[index - 1])
      const group = top()
      if (token.kind === 'punct') {
        if (token.text === '(') {
          const next = upper(tokens[index + 1])
          groups.push({
            scanned:
              (next !== undefined &&
                (OPERATIONS.has(next) || next === 'WITH' || next === 'VALUES')) ||
              ['FROM', 'JOIN', 'LATERAL', 'USING'].includes(before ?? '') ||
              tokens[index + 1]?.text === '(',
            inFrom: false,
          })
        } else if (token.text === ')' && groups.length > 1) groups.pop()
        else if (token.text === ',' && group.scanned && group.inFrom) {
          const target = name(index + 1, true)
          if (target.value !== undefined) parts.push(target.value)
          index = target.end - 1
        }
        continue
      }
      if (word === undefined || !group.scanned) continue
      const startsStatement = index === firstWord || tokens[index - 1]?.text === '('
      if (
        (OPERATIONS.has(word) && !NOT_AN_OPERATION_AFTER.has(before ?? '')) ||
        (LEADING_OPERATIONS.has(word) && startsStatement)
      ) {
        parts.push(word)
        group.inFrom = false
        if (word !== 'UPDATE') continue
        const target = name(index + 1, false)
        if (target.value !== undefined) parts.push(target.value)
        index = target.end - 1
      } else if (END_OF_FROM.has(word)) group.inFrom = false
      else if (TARGET_KEYWORDS.has(word) && before !== 'DISTINCT') {
        const target = name(index + 1, word === 'FROM' || word === 'JOIN' || word === 'USING')
        if (word === 'FROM' || word === 'USING') group.inFrom = true
        if (target.value !== undefined) parts.push(target.value)
        index = target.end - 1
      }
    }
  }

  const kept: string[] = []
  let length = 0
  for (const part of parts) {
    const added = length + part.length + (kept.length === 0 ? 0 : 1)
    if (added > MAX_LENGTH) break
    kept.push(part)
    length = added
  }
  if (kept.length === 0) return undefined
  return { summary: kept.join(' '), operation: first }
}
