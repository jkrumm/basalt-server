/**
 * A delivery worker as a process of its own, so a test can kill it. Arguments: the database URL, then `hang` (the
 * gateway takes the message and never answers) or `ok`. It prints `post <id>` per message, and its log lines.
 */
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Logger from 'effect/Logger'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { DELIVERY_QUEUE, type Delivery } from '../../src/core/outbox.ts'
import { deliver } from '../../src/services/delivery.ts'
import { recordingAttempts } from '../../src/services/fakes.ts'
import { Gateway } from '../../src/services/gateway.ts'
import { Jobs } from '../../src/services/jobs.ts'
import { OutboxStore } from '../../src/services/outbox.ts'
import { testJobsLayer } from './jobs.ts'

const [url = '', mode] = process.argv.slice(2)

const delivered: Delivery = { ok: true }
const gateway = Layer.succeed(
  Gateway,
  Gateway.of({
    post: (message) =>
      Effect.andThen(
        Effect.sync(() => process.stdout.write(`post ${message.id}\n`)),
        mode === 'hang' ? Effect.never : Effect.succeed(delivered),
      ),
  }),
)
const lines = Logger.layer([
  Logger.make(({ message }) => {
    process.stdout.write(`${Array.isArray(message) ? message.join(' ') : String(message)}\n`)
  }),
])
const worker = Layer.effectDiscard(Jobs.use((jobs) => jobs.work(DELIVERY_QUEUE, deliver)))
const below = Layer.mergeAll(gateway, recordingAttempts().layer, OutboxStore.layer).pipe(
  Layer.provideMerge(testJobsLayer(url)),
)
await ManagedRuntime.make(worker.pipe(Layer.provide(below), Layer.provide(lines))).context()
