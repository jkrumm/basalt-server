import { defineConfig } from 'drizzle-kit'

// For `generate`, which needs no database; the server applies the migrations itself at boot.
// drizzle-kit loads the config as a default export.
// oxlint-disable-next-line import/no-default-export
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/services/schema.ts',
  out: './drizzle',
  schemaFilter: ['reference'],
  migrations: { schema: 'reference', table: '__drizzle_migrations' },
})
