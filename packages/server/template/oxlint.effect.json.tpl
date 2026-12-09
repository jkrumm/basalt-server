{
  "$schema": "./node_modules/@effect/tsgo/oxlint-schema.json",
  "extends": [
    "./node_modules/@effect/tsgo/oxlint-presets/recommended.json",
    "./node_modules/basalt-server/oxlint-effect.json"
  ],
  "ignorePatterns": ["node_modules", "dist", "coverage"],
  "overrides": [{ "files": ["src/main.ts"], "rules": { "no-console": "off" } }]
}
