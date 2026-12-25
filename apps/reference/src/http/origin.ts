/**
 * The same-origin check of the cookie door. A browser sends a cookie along with a request another site makes, so the
 * cookie alone does not say who asked. A token needs no check: no browser adds one by itself.
 */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/**
 * Whether another origin made a request that may change something: an unsafe method, or an upgrade (a socket is read
 * across origins). `Sec-Fetch-Site` decides where the browser sends it. Without it the host of `Origin` must be the
 * request's own; the scheme is not compared, because TLS ends before the app. A request with neither header is no
 * browser's cross-site one.
 */
export function isForeign(request: Request): boolean {
  if (SAFE_METHODS.has(request.method) && !request.headers.has('upgrade')) return false
  const site = request.headers.get('sec-fetch-site')
  if (site !== null) return site !== 'same-origin'
  const origin = request.headers.get('origin')
  // An opaque origin is the text `null`, which is no URL and so foreign.
  return origin !== null && URL.parse(origin)?.host !== new URL(request.url).host
}
