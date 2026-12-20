import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FsObjectStore } from '../../src/common/objectStore.js';
import { sleep } from '../../src/common/util.js';
import { encodeSheet, type Mark } from '../../src/services/scoring/sheetFormat.js';
import { checksum } from '../../src/simulators/hub.js';
import { rollOf, startScoringHarness } from '../helpers/scoringHarness.js';

const SEED_COUNT = Number(process.env.SCAN_SEEDS ?? 5);
const STEPS = Number(process.env.SCAN_STEPS ?? 25);
const FIRST_SEED = Number(process.env.SCAN_FIRST_SEED ?? 1);
const SHEETS = 30;
const KEY: string[] = ['A', 'B', 'C', 'D', 'A', 'B', 'C', 'D', 'A', 'B'];
const seeds = Array.from({ length: SEED_COUNT }, (_, i) => FIRST_SEED + i);

function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let dir: string;
let store: FsObjectStore;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parikshahub-random-scans-'));
  store = new FsObjectStore(dir);
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

interface Planned {
  id: string;
  hub: string;
  sheets: Buffer[];
}

describe('random upload sequences keep every sheet exactly once (invariant 4)', () => {
  it.each(seeds)(
    'seed %i: dropped connections, resumes, flipped bits, repeated and re-labelled batches',
    async (seed) => {
      const rand = rng(seed * 104729);
      const pick = (n: number) => Math.floor(rand() * n);
      const h = await startScoringHarness({ store });
      await h.resetState();
      const workers = h.scan.startWorkers();
      try {
        const answersOf = (): Mark[] =>
          Array.from({ length: KEY.length }, () => {
            const r = rand();
            return r < 0.2 ? null : (['A', 'B', 'C', 'D'] as const)[pick(4)] as Mark;
          });
        const all: Buffer[] = [];
        for (let i = 1; i <= SHEETS; i += 1) {
          await h.addCandidate(rollOf(i), (i % 3) + 1);
          all.push(encodeSheet({ roll: rollOf(i), answers: answersOf() }));
        }

        const order = [...all].sort(() => rand() - 0.5);
        const batchCount = 3 + pick(3);
        const planned: Planned[] = [];
        const size = Math.ceil(order.length / batchCount);
        for (let b = 0; b < batchCount; b += 1) {
          const part = order.slice(b * size, (b + 1) * size);
          if (part.length > 0) {
            planned.push({ id: `B-${seed}-${b}`, hub: `hub-${1 + (b % 3)}`, sheets: part });
          }
        }

        let relabelled = 0;
        for (let step = 0; step < STEPS; step += 1) {
          const target = planned[pick(planned.length)] as Planned;
          const hub = h.hub(target.hub);
          const roll = rand();
          if (roll < 0.35) {
            await hub.uploadBatch(target.id, target.sheets, {
              dropConnectionAfter: pick(target.sheets.length + 1),
              flipBitOnFirstTry: () => rand() < 0.15,
              concurrency: 1 + pick(3),
              retryDelayMs: 5,
            });
          } else if (roll < 0.55) {
            await hub.uploadBatch(target.id, target.sheets, { concurrency: 1 + pick(3), retryDelayMs: 5 });
          } else if (roll < 0.7) {
            const no = 1 + pick(target.sheets.length);
            const opened = await hub.getBatch(target.id);
            if (opened.status === 200) {
              await hub.putSheet(target.id, no, target.sheets[no - 1] as Buffer);
            }
          } else if (roll < 0.85) {
            relabelled += 1;
            const other = h.hub(`hub-${1 + pick(3)}`);
            await other.uploadBatch(`B-${seed}-copy-${relabelled}`, target.sheets, { concurrency: 2, retryDelayMs: 5 });
          } else {
            await Promise.all([
              hub.uploadBatch(target.id, target.sheets, { concurrency: 2, retryDelayMs: 5 }),
              hub.uploadBatch(target.id, target.sheets, { concurrency: 3, retryDelayMs: 5 }),
            ]);
          }
        }

        for (const p of planned) {
          await h.hub(p.hub).uploadBatch(p.id, p.sheets, { concurrency: 2, retryDelayMs: 5 });
        }

        const start = Date.now();
        for (;;) {
          const res = await h.pool.query(`SELECT count(*)::int AS n FROM sheets WHERE status = 'READ'`);
          if (res.rows[0].n === SHEETS) {
            break;
          }
          if (Date.now() - start > 60000) {
            const states = await h.pool.query(`SELECT status, count(*)::int AS n FROM sheets GROUP BY status`);
            throw new Error(`sheets did not all get read: ${JSON.stringify(states.rows)}`);
          }
          await sleep(50);
        }

        const stored = await h.pool.query(
          `SELECT count(*)::int AS n, count(DISTINCT content_hash)::int AS distinct_hashes FROM sheets`,
        );
        expect(stored.rows[0], 'a sheet was lost or stored twice').toEqual({ n: SHEETS, distinct_hashes: SHEETS });
        for (const bytes of all) {
          const rows = await h.pool.query(`SELECT status, object_key FROM sheets WHERE content_hash = $1`, [
            checksum(bytes),
          ]);
          expect(rows.rows, 'a sheet is missing or stored more than once').toHaveLength(1);
          expect(rows.rows[0].status).toBe('READ');
          const back = await store.get(rows.rows[0].object_key as string);
          expect(back?.equals(bytes), 'the stored image differs from what the hub sent').toBe(true);
        }
        expect((await h.events('SheetReceived')).length, 'SheetReceived must be one per sheet').toBe(SHEETS);
        expect((await h.events('SheetRead')).length, 'SheetRead must be one per sheet').toBe(SHEETS);
        const audit = await h.api('GET', '/admin/audit/scans', { token: h.adminToken() });
        expect(audit.json.ok, JSON.stringify(audit.json)).toBe(true);

        const key = await h.api('POST', '/admin/keys/initial', {
          token: h.adminToken(),
          body: { reason: 'official key', shifts: [1, 2, 3].map((shift) => ({ shift, answers: KEY })) },
        });
        expect(key.status).toBe(201);
        const scoredTogether = await Promise.all([h.marks.scoreAll(), h.marks.scoreAll(), h.marks.scoreAll()]);
        expect(scoredTogether.reduce((a, b) => a + b, 0), 'every sheet is scored once however many workers run').toBe(SHEETS);
        expect(await h.marks.scoreAll(), 'a second pass scored something again').toBe(0);
        const twice = await h.pool.query(
          `SELECT sheet_id FROM scores GROUP BY sheet_id, key_version HAVING count(*) > 1`,
        );
        expect(twice.rows, 'a sheet has two scores for one key').toEqual([]);
        const scored = await h.pool.query(`SELECT count(DISTINCT sheet_id)::int AS n FROM scores`);
        expect(scored.rows[0].n).toBe(SHEETS);

        const dupes = await h.pool.query(`SELECT count(*)::int AS n FROM sheet_duplicates`);
        process.stdout.write(
          `scan seed ${seed}: ${STEPS} random steps, ${planned.length} batches, ${relabelled} re-labelled copies, ${dupes.rows[0].n} duplicates answered, ${SHEETS} sheets stored once and scored once\n`,
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(`scan seed ${seed} failed: ${message}`, { cause: err });
      } finally {
        await workers.close();
        await h.close();
      }
    },
    180000,
  );
});
