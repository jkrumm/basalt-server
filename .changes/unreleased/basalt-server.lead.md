# The typed health route

`basalt-server/elysia` now exports `healthRoutes(lifecycle.health)`, a public `GET /health` with response schemas for the OpenAPI document. A server on Elysia 2 that wrote this route itself can delete its copy and mount this one; `lifecycle.health.response()` stays.
