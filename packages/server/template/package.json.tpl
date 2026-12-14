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
    "@opentelemetry/context-async-hooks": "{{pin:@opentelemetry/context-async-hooks}}",
    "@opentelemetry/core": "{{pin:@opentelemetry/core}}",
    "@opentelemetry/exporter-logs-otlp-proto": "{{pin:@opentelemetry/exporter-logs-otlp-proto}}",
    "@opentelemetry/exporter-metrics-otlp-proto": "{{pin:@opentelemetry/exporter-metrics-otlp-proto}}",
    "@opentelemetry/exporter-trace-otlp-proto": "{{pin:@opentelemetry/exporter-trace-otlp-proto}}",
    "@opentelemetry/resources": "{{pin:@opentelemetry/resources}}",
    "@opentelemetry/sdk-logs": "{{pin:@opentelemetry/sdk-logs}}",
    "@opentelemetry/sdk-metrics": "{{pin:@opentelemetry/sdk-metrics}}",
    "@opentelemetry/sdk-trace": "{{pin:@opentelemetry/sdk-trace}}",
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
  "packageManager": "bun@{{pin:bun}}",
  "basaltServer": {
    "strict": true
  }
}
