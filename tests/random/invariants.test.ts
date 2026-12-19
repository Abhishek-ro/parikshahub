import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FsObjectStore } from '../../src/common/objectStore.js';
import { World } from '../helpers/world.js';

const SEED_COUNT = Number(process.env.INVARIANT_SEEDS ?? 8);
const STEPS = Number(process.env.INVARIANT_STEPS ?? 150);
const FIRST_SEED = Number(process.env.INVARIANT_FIRST_SEED ?? 1);
const seeds = Array.from({ length: SEED_COUNT }, (_, i) => FIRST_SEED + i);

let dir: string;
let store: FsObjectStore;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parikshahub-random-'));
  store = new FsObjectStore(dir);
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('random operation sequences keep every invariant', () => {
  it.each(seeds)(
    'seed %i: payments, objections, refunds, scoring, key revisions and results under duplicated, late and reordered events',
    async (seed) => {
      const world = await World.create(seed, store);
      try {
        for (let i = 0; i < STEPS; i += 1) {
          await world.step(i);
        }
        await world.finish();
        const summary = await world.verifyEnd();
        expect(summary.candidates).toBeGreaterThan(0);
        process.stdout.write(
          `seed ${seed}: ${STEPS} random steps, ${summary.candidates} candidates, ${summary.objections} objections, ${summary.refunds} refunds, ${summary.revisions} result revisions, ${world.bus.delivered} events delivered, ${world.bus.duplicated} duplicated, ${world.bus.retried} retried\n`,
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(`seed ${seed} failed: ${message}\nlast steps: ${world.trace.slice(-25).join(' ')}`, { cause: err });
      } finally {
        await world.close();
      }
    },
    180000,
  );
});
