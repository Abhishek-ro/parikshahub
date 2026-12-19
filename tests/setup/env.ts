export const TEST_DB_NAME = process.env.TEST_DB_NAME ?? 'registration_test';
export const ALLOCATION_TEST_DB_NAME = process.env.ALLOCATION_TEST_DB_NAME ?? 'allocation_test';
export const SCORING_TEST_DB_NAME = process.env.SCORING_TEST_DB_NAME ?? 'scoring_test';
export const RESULTS_TEST_DB_NAME = process.env.RESULTS_TEST_DB_NAME ?? 'results_test';
export const NOTIFICATIONS_TEST_DB_NAME = process.env.NOTIFICATIONS_TEST_DB_NAME ?? 'notifications_test';

export function adminUrl(): string {
  return process.env.PG_ADMIN_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';
}

export function testDbUrl(): string {
  return (
    process.env.TEST_REGISTRATION_DB_URL ??
    `postgres://registration:registration@localhost:5432/${TEST_DB_NAME}`
  );
}

export function allocationTestDbUrl(): string {
  return (
    process.env.TEST_ALLOCATION_DB_URL ??
    `postgres://allocation:allocation@localhost:5432/${ALLOCATION_TEST_DB_NAME}`
  );
}

export function scoringTestDbUrl(): string {
  return (
    process.env.TEST_SCORING_DB_URL ??
    `postgres://scoring:scoring@localhost:5432/${SCORING_TEST_DB_NAME}`
  );
}

export function resultsTestDbUrl(): string {
  return (
    process.env.TEST_RESULTS_DB_URL ??
    `postgres://results:results@localhost:5432/${RESULTS_TEST_DB_NAME}`
  );
}

export function notificationsTestDbUrl(): string {
  return (
    process.env.TEST_NOTIFICATIONS_DB_URL ??
    `postgres://notifications:notifications@localhost:5432/${NOTIFICATIONS_TEST_DB_NAME}`
  );
}
