/**
 * `basalt-server/elysia`: what a server's Elysia edge shares. `elysia` is a peer dependency at the exact version of
 * `basalt-server/versions.json`: a server owns one copy, and two copies break the types.
 */
export { bearer, type BearerOptions, type Door } from './bearer.ts'
export {
  matchToken,
  MIN_TOKEN_LENGTH,
  namedToken,
  parseTokens,
  type NamedToken,
} from '../tokens.ts'
export { optionalJson } from './body.ts'
export { healthRoutes } from './health.ts'
export { readSignedCookie, type SignedCookieOptions } from './session.ts'
export { checkContract, openApiDocument, type ContractOptions } from './contract.ts'
export { createFeed, FEED_BACKLOG, type Feed, type FeedSubscription } from './feed.ts'
export {
  PROBLEM_TYPE,
  Problem,
  problemFromError,
  problemResponse,
  type JsonValue,
  type ProblemDocument,
} from './problem.ts'
export { requestSpan, type RequestSpanOptions } from './request-span.ts'
export {
  encodeFrame,
  SSE_HEARTBEAT_MS,
  sseResponse,
  sseSchema,
  type SseFrame,
  type SseOptions,
} from './sse.ts'
