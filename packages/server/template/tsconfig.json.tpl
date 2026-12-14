{
  "extends": ["basalt-config/tsconfig.base.json", "basalt-server/tsconfig-strict.json"],
  "compilerOptions": {
    "lib": ["ESNext"],
    "types": ["bun"],
    "plugins": [
      {
        "name": "@effect/language-service",
        "allowedUnstableApis": [
          "effect/http",
          "effect/persistence",
          "effect/sql",
          "@effect/sql-pg/PgClient",
          "@effect/opentelemetry/OtelTracer"
        ],
        "allowedExperimentalApis": [
          "effect/persistence/CircuitBreaker",
          "effect/http/HttpClient#withCircuitBreaker"
        ]
      }
    ]
  },
  "include": ["src", "test"]
}
