import { env, envInt } from '../../common/config.js';
import { jwtSecret } from '../../common/services.js';

export interface ScoringConfig {
  port: number;
  jwtSecret: string;
  maxSheetBytes: number;
}

export function loadConfig(): ScoringConfig {
  return {
    port: envInt('SCORING_PORT', 3003),
    jwtSecret: jwtSecret(),
    maxSheetBytes: envInt('SCAN_MAX_SHEET_BYTES', 8 * 1024 * 1024),
  };
}

export interface ScanConfig {
  queuePrefix: string;
  maxAttempts: number;
  backoffMs: number;
  lockDurationMs: number;
  stalledIntervalMs: number;
  concurrency: number;
  requeueAfterMs: number;
  readDelayMs: number;
  crashAfter: number | null;
}

export function loadScanConfig(): ScanConfig {
  const crash = envInt('SCAN_CRASH_AFTER', 0);
  return {
    queuePrefix: env('SCAN_QUEUE_PREFIX', 'parikshahub'),
    maxAttempts: envInt('SCAN_MAX_ATTEMPTS', 4),
    backoffMs: envInt('SCAN_BACKOFF_MS', 1000),
    lockDurationMs: envInt('SCAN_LOCK_MS', 30000),
    stalledIntervalMs: envInt('SCAN_STALL_MS', 30000),
    concurrency: envInt('SCAN_CONCURRENCY', 4),
    requeueAfterMs: envInt('SCAN_REQUEUE_AFTER_MS', 60000),
    readDelayMs: envInt('SCAN_READ_DELAY_MS', 0),
    crashAfter: crash > 0 ? crash : null,
  };
}

export interface MarkConfig {
  batchSize: number;
  lanes: number;
  pollMs: number;
  runPollMs: number;
  maxRunAttempts: number;
  crashAfter: number | null;
}

export function loadMarkConfig(): MarkConfig {
  const crash = envInt('SCORE_CRASH_AFTER', 0);
  return {
    batchSize: envInt('SCORE_BATCH_SIZE', 500),
    lanes: envInt('SCORE_LANES', 2),
    pollMs: envInt('SCORE_POLL_MS', 300),
    runPollMs: envInt('SCORE_RUN_POLL_MS', 500),
    maxRunAttempts: envInt('SCORE_RUN_ATTEMPTS', 5),
    crashAfter: crash > 0 ? crash : null,
  };
}
