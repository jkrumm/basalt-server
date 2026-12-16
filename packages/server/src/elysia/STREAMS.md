# Event streams

The SSE and feed helpers of `basalt-server/elysia`. The server's `AGENTS.md` (Elysia) points here.

- `sseResponse((signal) => generator, { signal: request.signal })` yields `{ event, data, id, retry }`, sends a comment every 5 s (`heartbeatMs`), and on abort runs the generator's `finally`. Pass `signal` to what it awaits; add `server?.timeout(request, 0)`.
- `sseSchema(frame)` is that route's `200` schema: the titled frame union, typed as the stream so Eden reads a stream and not one frame. Its title goes in `checkContract`'s `contentTypes` as `text/event-stream`.
- `createFeed<T>()` is an in-process broadcast for a stream route: `feed.publish(item)` where the change is committed; in the `sseResponse` generator `const subscription = feed.subscribe(signal)`, `for await (const item of subscription.items)`, and `subscription.close()` in `finally`. A listener `FEED_BACKLOG` (100) items behind is ended, `feed.close()` ends every stream and later ones at once (a drain step), `feed.subscribers()` counts the open ones. A second replica announces only its own items.

A handler slower than Bun's 10 s idle timeout: `app.listen({ port, idleTimeout: 255 })`, or `server?.timeout(request, seconds)` before its long work for one route (max 255 s).
