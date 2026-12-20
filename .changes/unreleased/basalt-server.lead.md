# Async sessions for bearer

`bearer()`'s `authenticate` can now be async, so you can look up a session in a database. It can also answer `{ caller, headers }` to set response headers on the reply, a 401 included. A guard's refusal before routing is now named `{METHOD} /*` in its request span instead of the bare method.
