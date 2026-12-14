`bearer()` can guard only part of the tree: with `guardedPrefixes: ['/api']` a server that also serves an SPA shell drops its own path guard, and every refusal now reads as 401 in an access log.
