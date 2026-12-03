# Serving a WebSocket

Serve sockets from `Bun.serve`'s native `websocket` handler beside Elysia's `fetch`, not Elysia's `.ws`: on one measured fan-out its p99 was 117 ms against 138 ms, and it avoids Elysia's open `.ws` reports (#1933, #2017, #1716). Drain the sockets in their own step, before the listener:

```ts
const sockets = new Set<ServerWebSocket<unknown>>() // `open` adds, `close` deletes
lifecycle.onDrain('sockets', async () => {
  const left = await drainSockets(sockets) // close(4002), wait until empty, at most 5 s (`boundMs`)
  if (left > 0) console.log(`drain: ${left} sockets still open`)
})
lifecycle.onDrain('listener', async () => {
  await drainListener(server)
  void server.stop(true) // closes what is left
})
```

- Close code `DRAIN_CLOSE_CODE` (4002) means "server draining, reconnect elsewhere": a client reconnects after a uniform random 0 to 2 s delay, so a restart does not meet one reconnect wave. Write down any other code your protocol uses beside it.
- Write and release a socket's state (a room) in the step before `sockets`, or in your `close` handler: `drainSockets` only closes and waits, and the handler's deletion from the set is what ends the wait.
- Never await `server.stop()` unbounded: before Bun 1.4.4 its promise did not resolve after server-side closes (Bun #36223). `drainListener` bounds that wait independently of the drain deadline.
