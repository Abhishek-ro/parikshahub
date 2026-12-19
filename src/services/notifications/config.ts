import { env, envInt } from '../../common/config.js';
import { jwtSecret } from '../../common/services.js';

export interface NotificationsConfig {
  port: number;
  jwtSecret: string;
  vendorUrl: string;
  vendorSecret: string;
  departmentSecret: string;
  smsPerSecond: number;
  whatsappPerSecond: number;
  sendTimeoutMs: number;
  maxAttempts: number;
  backoffBaseMs: number;
  claimTimeoutMs: number;
  receiptTimeoutMs: number;
  senderPollMs: number;
  senderBatch: number;
  deptMaxAttempts: number;
  deptTimeoutMs: number;
  deptBackoffBaseMs: number;
  deptPollMs: number;
}

export function loadConfig(): NotificationsConfig {
  return {
    port: envInt('NOTIFICATIONS_PORT', 3005),
    jwtSecret: jwtSecret(),
    vendorUrl: env('VENDOR_URL', 'http://localhost:4002'),
    vendorSecret: env('VENDOR_SECRET', 'dev-vendor-secret'),
    departmentSecret: env('DEPARTMENT_SECRET', 'dev-department-secret'),
    smsPerSecond: envInt('NOTIFY_SMS_PER_SECOND', 50),
    whatsappPerSecond: envInt('NOTIFY_WHATSAPP_PER_SECOND', 50),
    sendTimeoutMs: envInt('NOTIFY_SEND_TIMEOUT_MS', 3000),
    maxAttempts: envInt('NOTIFY_MAX_ATTEMPTS', 6),
    backoffBaseMs: envInt('NOTIFY_BACKOFF_BASE_MS', 500),
    claimTimeoutMs: envInt('NOTIFY_CLAIM_TIMEOUT_MS', 30000),
    receiptTimeoutMs: envInt('NOTIFY_RECEIPT_TIMEOUT_MS', 60000),
    senderPollMs: envInt('NOTIFY_SENDER_POLL_MS', 200),
    senderBatch: envInt('NOTIFY_SENDER_BATCH', 25),
    deptMaxAttempts: envInt('DEPT_MAX_ATTEMPTS', 8),
    deptTimeoutMs: envInt('DEPT_TIMEOUT_MS', 3000),
    deptBackoffBaseMs: envInt('DEPT_BACKOFF_BASE_MS', 500),
    deptPollMs: envInt('DEPT_POLL_MS', 300),
  };
}
