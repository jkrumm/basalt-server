{
  "name": "{{name}}",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "scripts": {
    "start": "bun src/main.ts"
  },
  "dependencies": {
    "@effect/opentelemetry": "{{pin:@effect/opentelemetry}}",
    "@effect/sql-pg": "{{pin:@effect/sql-pg}}",
    "@elysia/openapi": "{{pin:@elysia/openapi}}",
    "@opentelemetry/api": "{{pin:@opentelemetry/api}}",
    "basalt-server": "{{pin:basalt-server}}",
    "drizzle-orm": "{{pin:drizzle-orm}}",
    "effect": "{{pin:effect}}",
    "elysia": "{{pin:elysia}}",
    "exact-mirror": "{{pin:exact-mirror}}",
    "openapi-types": "{{pin:openapi-types}}",
    "typebox": "{{pin:typebox}}",
    "zod": "{{pin:zod}}"
  },
  "devDependencies": {
    "@effect/tsgo": "{{pin:@effect/tsgo}}",
    "@types/bun": "{{pin:@types/bun}}",
    "basalt-config": "{{pin:basalt-config}}",
    "oxfmt": "{{pin:oxfmt}}",
    "oxlint": "{{pin:oxlint}}",
    "oxlint-tsgolint": "{{pin:oxlint-tsgolint}}",
    "typescript": "{{pin:typescript}}"
  },
  "packageManager": "bun@{{pin:bun}}"
}
