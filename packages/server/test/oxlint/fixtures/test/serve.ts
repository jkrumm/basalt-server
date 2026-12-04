export const unbound = Bun.serve({ port: 0, fetch: () => new Response() })
export const pinned = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() })
