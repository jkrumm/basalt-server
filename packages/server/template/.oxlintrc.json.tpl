{
  "$schema": "./node_modules/oxlint/configuration_schema.json",
  "extends": ["./node_modules/basalt-server/oxlint.json"],
  "ignorePatterns": ["node_modules", "dist", "coverage"],
  "overrides": [{ "files": ["src/main.ts"], "rules": { "no-console": "off" } }]
}
