/**
 * Reads a cookie that Elysia signed (`new Elysia({ cookie: { secrets, sign: ['session'] } })`) from a `Request`, for
 * `bearer`'s `authenticate`, which gets the request and no cookie jar. `elysia` exports no `unsignCookie`, so a server
 * would copy Elysia's format: `<value>.<base64 HMAC-SHA256, no padding>`, keyed by `<name length>\0<name><secret>`.
 *
 * A missing, malformed or tampered cookie answers `undefined`, never a throw, so `authenticate` refuses with 401.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

export type SignedCookieOptions = {
  readonly name: string
  /** Elysia's `secrets`: the first signs, any verifies, so a rotation lists the old one after the new. A blank or `null` entry never verifies. */
  readonly secrets: string | readonly (string | null)[]
  /**
   * Also accept a signature made with the bare secret, which Elysia reads unless its `cookie.legacySignature` is
   * false but never writes: it signs bound to the name. Default: false, so a value signed for another cookie name is refused.
   */
  readonly legacy?: boolean
}

const digest = (value: string) => createHash('sha256').update(value).digest()

function cookieValue(header: string, name: string): string | undefined {
  for (const part of header.split(';')) {
    const equals = part.indexOf('=')
    if (equals < 0 || part.slice(0, equals).trim() !== name) continue
    const raw = part.slice(equals + 1).trim()
    const quoted = raw.length > 1 && raw.startsWith('"') && raw.endsWith('"')
    try {
      return decodeURIComponent(quoted ? raw.slice(1, -1) : raw)
    } catch {
      return undefined
    }
  }
  return undefined
}

function sign(value: string, key: string): string {
  return createHmac('sha256', key).update(value).digest('base64').replace(/=+$/, '')
}

/**
 * The value of the signed cookie `name`, or `undefined` when it is absent, unsigned, tampered or signed with another
 * secret. The value is the string Elysia signed: a JSON value is the server's to parse, and an expiry is a field in it.
 * A cookie is sent by the browser on its own, so the same-origin check stays the server's.
 */
export function readSignedCookie(
  request: Request,
  options: SignedCookieOptions,
): string | undefined {
  const { name, secrets, legacy = false } = options
  const header = request.headers.get('cookie')
  if (header === null) return undefined
  const signed = cookieValue(header, name)
  const dot = signed?.lastIndexOf('.') ?? -1
  if (signed === undefined || dot < 0) return undefined
  const value = signed.slice(0, dot)
  const presented = digest(signed)
  let matched = false
  for (const secret of typeof secrets === 'string' ? [secrets] : secrets) {
    if (secret === null || secret.trim() === '') continue
    const keys = legacy
      ? [`${name.length}\0${name}${secret}`, secret]
      : [`${name.length}\0${name}${secret}`]
    // Every key is tried, whichever one matches, so the time does not tell which secret a forgery came near.
    for (const key of keys) {
      if (timingSafeEqual(digest(`${value}.${sign(value, key)}`), presented)) matched = true
    }
  }
  return matched ? value : undefined
}
