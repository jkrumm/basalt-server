# Signed cookies, public routes and problem extensions

With `readSignedCookie`, your server can verify cookies Elysia signed, so bearer's `authenticate` can admit a signed session, while a tampered cookie gets a 401. bearer's `publicPrefixes` opens a whole subtree such as `/api/auth/*` without a token and keeps the rest of a guarded prefix denied. `problemResponse` now carries RFC 9457 extension members, such as `rev` on a 409, but they cannot override the four standard ones.
