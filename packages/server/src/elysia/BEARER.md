# Bearer guard

The `bearer` plugin of `basalt-server/elysia`. The server's `AGENTS.md` (Elysia) points here.

- `bearer`: `name:token` pairs, tokens 32 characters or more, names unique. Deny by default in `onRequest` (never `onTransform` or `derive`), before routing: an unknown path is a 401 with `WWW-Authenticate: Bearer` and a problem document. `caller` (the token's name) is in context only after validation: to name every accepted request, a 422 too, pass `onCaller({ caller, request })`, called in `onRequest` inside `requestSpan`'s span.
- A second door (a cookie session) is `bearer`'s `authenticate(request)`, not a guard of your own: the caller's name or `undefined`, asked without a valid token on a path that is not public. Synchronous, headers only (never the body); signature, session store and the same-origin check are yours. `tokens: []` is allowed with it.
- A server that also serves what anyone may load (an SPA shell) sets `guardedPrefixes: ['/api']`: `/api` and `/api/...` stay denied by default and every route outside is public, with no name and no `authenticate` call. Never open a shell through `authenticate`.
