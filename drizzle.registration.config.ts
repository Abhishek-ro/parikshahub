import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: ['./src/common/schema.ts', './src/services/registration/schema.ts'],
  out: './drizzle/registration',
});
