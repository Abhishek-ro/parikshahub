import { createHash } from 'node:crypto';
import { sleep } from '../common/util.js';

export class ConnectionLost extends Error {}

export interface HubClientOptions {
  baseUrl: string;
  hubId: string;
  token: string;
}

export interface PutResult {
  status: number;
  json: any;
}

export interface UploadFaults {
  dropConnectionAfter?: number;
  flipBitOnFirstTry?: (sheetNo: number) => boolean;
  retryDelayMs?: number;
  maxTries?: number;
  concurrency?: number;
}

export interface UploadSummary {
  batchId: string;
  expected: number;
  alreadyThere: number;
  sent: number;
  duplicatesAnswered: number;
  retries: number;
  rejectedForChecksum: number;
  lostConnection: boolean;
}

export function checksum(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export class HubClient {
  constructor(private readonly opts: HubClientOptions) {}

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return { authorization: `Bearer ${this.opts.token}`, ...extra };
  }

  private url(path: string): string {
    return `${this.opts.baseUrl}/hubs/${this.opts.hubId}${path}`;
  }

  async openBatch(batchId: string, expectedSheets?: number): Promise<PutResult> {
    const res = await fetch(this.url('/batches'), {
      method: 'POST',
      headers: this.headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ batchId, expectedSheets }),
    });
    return { status: res.status, json: await res.json() };
  }

  async getBatch(batchId: string): Promise<PutResult> {
    const res = await fetch(this.url(`/batches/${batchId}`), { headers: this.headers() });
    return { status: res.status, json: await res.json() };
  }

  async putSheet(
    batchId: string,
    sheetNo: number,
    bytes: Buffer,
    options: { claimedChecksum?: string | null; sendBytes?: Buffer } = {},
  ): Promise<PutResult> {
    const claimed = options.claimedChecksum === undefined ? checksum(bytes) : options.claimedChecksum;
    const res = await fetch(this.url(`/batches/${batchId}/sheets/${sheetNo}`), {
      method: 'PUT',
      headers: this.headers({
        'content-type': 'application/octet-stream',
        ...(claimed ? { 'x-content-sha256': claimed } : {}),
      }),
      body: new Uint8Array(options.sendBytes ?? bytes),
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    return { status: res.status, json };
  }

  async uploadBatch(batchId: string, sheets: Buffer[], faults: UploadFaults = {}): Promise<UploadSummary> {
    const summary: UploadSummary = {
      batchId,
      expected: sheets.length,
      alreadyThere: 0,
      sent: 0,
      duplicatesAnswered: 0,
      retries: 0,
      rejectedForChecksum: 0,
      lostConnection: false,
    };
    const opened = await this.openBatch(batchId, sheets.length);
    if (opened.status >= 300) {
      throw new Error(`could not open batch: ${opened.status} ${JSON.stringify(opened.json)}`);
    }
    const missing: number[] = opened.json.missingSheetNos ?? sheets.map((_, i) => i + 1);
    summary.alreadyThere = sheets.length - missing.length;
    const queue = [...missing];
    const maxTries = faults.maxTries ?? 5;
    const retryDelay = faults.retryDelayMs ?? 20;
    let started = 0;

    const lane = async (): Promise<void> => {
      for (;;) {
        const sheetNo = queue.shift();
        if (sheetNo === undefined) {
          return;
        }
        if (faults.dropConnectionAfter !== undefined && started >= faults.dropConnectionAfter) {
          summary.lostConnection = true;
          return;
        }
        started += 1;
        const bytes = sheets[sheetNo - 1] as Buffer;
        for (let attempt = 1; attempt <= maxTries; attempt += 1) {
          const flip = attempt === 1 && faults.flipBitOnFirstTry?.(sheetNo);
          let sendBytes = bytes;
          if (flip) {
            sendBytes = Buffer.from(bytes);
            sendBytes[0] = (sendBytes[0] ?? 0) ^ 1;
          }
          let result: PutResult;
          try {
            result = await this.putSheet(batchId, sheetNo, bytes, { sendBytes });
          } catch {
            summary.retries += 1;
            await sleep(retryDelay * attempt);
            continue;
          }
          if (result.status === 422 && result.json?.code === 'checksum_mismatch') {
            summary.rejectedForChecksum += 1;
            summary.retries += 1;
            await sleep(retryDelay * attempt);
            continue;
          }
          if (result.status >= 500) {
            summary.retries += 1;
            await sleep(retryDelay * attempt);
            continue;
          }
          if (result.status === 201) {
            summary.sent += 1;
          } else if (result.status === 200) {
            summary.duplicatesAnswered += 1;
          } else {
            throw new Error(`sheet ${sheetNo} refused: ${result.status} ${JSON.stringify(result.json)}`);
          }
          break;
        }
      }
    };
    await Promise.all(Array.from({ length: faults.concurrency ?? 4 }, () => lane()));
    return summary;
  }
}
