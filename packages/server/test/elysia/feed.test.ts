import { expect, test } from 'bun:test'
import { createFeed, FEED_BACKLOG } from '../../src/elysia/index.ts'

test('tells every subscriber each item, in order', async () => {
  const feed = createFeed<number>()
  const [a, b] = [
    feed.subscribe(new AbortController().signal),
    feed.subscribe(new AbortController().signal),
  ]
  expect(feed.subscribers()).toBe(2)
  for (const n of [1, 2, 3]) feed.publish(n)
  feed.close()
  expect(await Array.fromAsync(a.items)).toEqual([1, 2, 3])
  expect(await Array.fromAsync(b.items)).toEqual([1, 2, 3])
})

test('an abort ends the stream, and closing the subscription forgets it', async () => {
  const feed = createFeed<number>()
  const client = new AbortController()
  const subscription = feed.subscribe(client.signal)
  client.abort()
  expect(await Array.fromAsync(subscription.items)).toEqual([])
  expect(feed.subscribers()).toBe(1)
  subscription.close()
  expect(feed.subscribers()).toBe(0)
})

test('closing the feed ends open subscriptions, and later ones at once', async () => {
  const feed = createFeed<number>()
  const open = feed.subscribe(new AbortController().signal)
  feed.close()
  expect(await Array.fromAsync(open.items)).toEqual([])
  const late = feed.subscribe(new AbortController().signal)
  expect(await Array.fromAsync(late.items)).toEqual([])
})

test('a listener that falls behind is ended after its backlog', async () => {
  const feed = createFeed<number>()
  const subscription = feed.subscribe(new AbortController().signal)
  for (let n = 0; n < FEED_BACKLOG + 5; n += 1) feed.publish(n)
  const read = await Array.fromAsync(subscription.items)
  expect(read).toHaveLength(FEED_BACKLOG)
  expect(read[0]).toBe(0)
  subscription.close()
  expect(feed.subscribers()).toBe(0)
})

// `for await` cancels its stream on an early exit, as when a generator is returned at a `yield`.
test('a reader that stopped early can still be published to and closed', async () => {
  const feed = createFeed<number>()
  const subscription = feed.subscribe(new AbortController().signal)
  await subscription.items.cancel()
  expect(() => feed.publish(1)).not.toThrow()
  expect(() => subscription.close()).not.toThrow()
  expect(feed.subscribers()).toBe(0)
})

test('a signal that already aborted gives an ended subscription', async () => {
  const feed = createFeed<number>()
  const subscription = feed.subscribe(AbortSignal.abort())
  expect(await Array.fromAsync(subscription.items)).toEqual([])
  subscription.close()
})
