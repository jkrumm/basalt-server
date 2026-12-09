import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'

/** New ids, as a service so a test counts them up. */
export class Ids extends Context.Service<Ids, { readonly next: Effect.Effect<string> }>()(
  'basalt-reference/services/ids/Ids',
) {
  static readonly layer = Layer.succeed(
    Ids,
    Ids.of({ next: Effect.sync(() => crypto.randomUUID()) }),
  )
}
