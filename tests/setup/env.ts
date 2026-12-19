export const TEST_DB_NAME = process.env.TEST_DB_NAME ?? 'registration_test';

export function adminUrl(): string {
  return process.env.PG_ADMIN_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';
}

export function testDbUrl(): string {
  return (
    process.env.TEST_REGISTRATION_DB_URL ??
    `postgres://registration:registration@localhost:5432/${TEST_DB_NAME}`
  );
}
