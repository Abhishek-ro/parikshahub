import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: ['./src/common/schema.ts', './src/services/allocation/schema.ts'],
  out: './drizzle/allocation',
});
