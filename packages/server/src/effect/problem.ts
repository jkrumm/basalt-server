/**
 * The answer to a thrown error, in one place: a tagged error of the services, a validation, an unknown route and a
 * defect all become an RFC 9457 problem document. What needs no Effect is `problemFromError` of the edge; this adds the tags,
 * the client that left and the database that is away.
 */
import * as Predicate from 'effect/Predicate'
import { problemFromError, problemResponse, type ProblemDocument } from '../elysia/problem.ts'
import { isDatabaseUnavailable } from './outage.ts'
import { ClientGone } from './run.ts'

/**
 * One document per tag of `Tagged`, or a function of that tag's error returning one: a tag with no document does not
 * compile.
 */
export type TaggedProblems<Tagged extends { readonly _tag: string }> = {
  readonly [Tag in Tagged['_tag']]:
    | ProblemDocument
    | ((error: Extract<Tagged, { readonly _tag: Tag }>) => ProblemDocument)
}

/**
 * The app's `onError`: `createErrorProblem<AppError>(documents)(error, report)`. A client that left gets a 499 nobody
 * reads; a database that is away (`isDatabaseUnavailable`) gets a 503 `database_unavailable` with `Retry-After`, which is no defect to report
 * (the outage shows on the request span and in `/health`); nothing of any other server error reaches the body, which
 * `report` receives instead.
 */
export function createErrorProblem<Tagged extends { readonly _tag: string }>(
  documents: TaggedProblems<Tagged>,
): (error: unknown, report: (error: unknown) => void) => Response {
  const byTag: Readonly<Record<string, ProblemDocument | ((error: never) => ProblemDocument)>> =
    documents
  const tags = Object.keys(byTag)
  return (error, report) => {
    if (error instanceof ClientGone) return new Response(null, { status: 499 })
    const tag = tags.find((each) => Predicate.isTagged(error, each))
    const tagged = tag === undefined ? undefined : byTag[tag]
    if (typeof tagged === 'function') {
      // The tag was just matched, so this is the error the function takes.
      return problemResponse((tagged as (error: unknown) => ProblemDocument)(error))
    }
    if (tagged) return problemResponse(tagged)
    if (isDatabaseUnavailable(error)) {
      return problemResponse(
        {
          status: 503,
          type: 'database_unavailable',
          title: 'Service Unavailable',
          detail: 'The database cannot be reached now. Try again shortly.',
        },
        { 'retry-after': '1' },
      )
    }
    return problemFromError(error, report)
  }
}
