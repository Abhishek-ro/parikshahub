import { Decimal } from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { scoreAnswers, ScoreShapeError, type KeyRow } from '../../src/services/scoring/marks.js';
import { moments, normalisedMark, planNormalisation } from '../../src/services/scoring/normalisation.js';
import type { Answer } from '../../src/services/scoring/sheetFormat.js';

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const OPTIONS: ('A' | 'B' | 'C' | 'D')[] = ['A', 'B', 'C', 'D'];

describe('scoring one sheet in quarter points', () => {
  it('gives +4 for right, -1 for wrong, 0 for blank and +4 for a dropped question', () => {
    const key: KeyRow[] = [
      { answer: 'A', dropped: false },
      { answer: 'B', dropped: false },
      { answer: 'C', dropped: false },
      { answer: 'D', dropped: false },
      { answer: null, dropped: true },
    ];
    const answers: Answer[] = ['A', 'C', null, 'D', 'B'];
    const result = scoreAnswers(answers, key);
    expect(result).toEqual({ quarters: 11, correct: 2, wrong: 1, blank: 1, dropped: 1, awards: [4, -1, 0, 4, 4] });
  });

  it('gives a dropped question to a blank and to a wrong answer too, and never counts it as wrong', () => {
    const key: KeyRow[] = [{ answer: null, dropped: true }];
    for (const given of [null, 'A', 'D'] as Answer[]) {
      const r = scoreAnswers([given], key);
      expect(r.quarters).toBe(4);
      expect(r.wrong).toBe(0);
      expect(r.dropped).toBe(1);
    }
  });

  it('refuses a sheet with a different number of answers than the key', () => {
    expect(() => scoreAnswers(['A'], [{ answer: 'A', dropped: false }, { answer: 'B', dropped: false }])).toThrow(
      ScoreShapeError,
    );
  });

  it('keeps its arithmetic identities over many random sheets and keys', () => {
    const random = rng(7);
    for (let round = 0; round < 400; round += 1) {
      const questions = 1 + Math.floor(random() * 120);
      const key: KeyRow[] = Array.from({ length: questions }, () =>
        random() < 0.08
          ? { answer: null, dropped: true }
          : { answer: OPTIONS[Math.floor(random() * 4)] as 'A', dropped: false },
      );
      const answers: Answer[] = Array.from({ length: questions }, () =>
        random() < 0.2 ? null : (OPTIONS[Math.floor(random() * 4)] as Answer),
      );
      const r = scoreAnswers(answers, key);
      expect(r.quarters).toBe(4 * r.correct - r.wrong + 4 * r.dropped);
      expect(r.correct + r.wrong + r.blank + r.dropped).toBe(questions);
      expect(r.awards.reduce((a, b) => a + b, 0)).toBe(r.quarters);
      expect(r.dropped).toBe(key.filter((k) => k.dropped).length);
    }
  });
});

describe('normalisation arithmetic', () => {
  function reference(rows: { shift: number; quarters: number }[]) {
    const all = rows.map((r) => new Decimal(r.quarters).div(4));
    const stats = (values: Decimal[]) => {
      const n = new Decimal(values.length);
      const mean = values.reduce((a, b) => a.plus(b), new Decimal(0)).div(n);
      const variance = values.reduce((a, b) => a.plus(b.minus(mean).pow(2)), new Decimal(0)).div(n);
      return { mean, sd: variance.sqrt() };
    };
    const overall = stats(all);
    const perShift = new Map<number, { mean: Decimal; sd: Decimal }>();
    for (const shift of new Set(rows.map((r) => r.shift))) {
      perShift.set(shift, stats(rows.filter((r) => r.shift === shift).map((r) => new Decimal(r.quarters).div(4))));
    }
    return (shift: number, quarters: number): string => {
      const s = perShift.get(shift) as { mean: Decimal; sd: Decimal };
      const raw = new Decimal(quarters).div(4);
      const value = s.sd.isZero() ? overall.mean : overall.mean.plus(overall.sd.mul(raw.minus(s.mean)).div(s.sd));
      return value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
    };
  }

  function plan(rows: { shift: number; quarters: number }[]) {
    const byShift = new Map<number, { n: number; sq: bigint; ssq: bigint }>();
    for (const r of rows) {
      const cur = byShift.get(r.shift) ?? { n: 0, sq: 0n, ssq: 0n };
      cur.n += 1;
      cur.sq += BigInt(r.quarters);
      cur.ssq += BigInt(r.quarters * r.quarters);
      byShift.set(r.shift, cur);
    }
    return planNormalisation(
      [...byShift].map(([shift, v]) => ({ shift, n: v.n, sumQuarters: v.sq, sumSquares: v.ssq })),
    );
  }

  it('uses the population standard deviation', () => {
    const m = moments(2, 40n + 44n, 40n * 40n + 44n * 44n);
    expect(m.mean.toString()).toBe('10.5');
    expect(m.sd.toString()).toBe('0.5');
  });

  it('matches a plain value by value calculation for random scores in three shifts', () => {
    const random = rng(11);
    const rows = Array.from({ length: 500 }, () => {
      const shift = 1 + Math.floor(random() * 3);
      return { shift, quarters: Math.floor(random() * 300) - 40 + shift * 10 };
    });
    const expected = reference(rows);
    const p = plan(rows);
    for (const r of rows) {
      expect(normalisedMark(p, r.shift, r.quarters)).toBe(expected(r.shift, r.quarters));
    }
  });

  it('rounds half up once at the very end', () => {
    const p = planNormalisation([{ shift: 1, n: 2, sumQuarters: 80n, sumSquares: 3200n }]);
    p.overall.mean = new Decimal('10.385');
    p.overall.sd = new Decimal('1');
    p.shifts.set(1, { n: 2, mean: new Decimal('10'), sd: new Decimal('1') });
    expect(normalisedMark(p, 1, 40)).toBe('10.39');
    p.overall.mean = new Decimal('10.384999');
    expect(normalisedMark(p, 1, 40)).toBe('10.38');
  });

  it('gives the overall mean to everyone in a shift where all marks are equal', () => {
    const rows = [
      { shift: 1, quarters: 40 },
      { shift: 1, quarters: 40 },
      { shift: 2, quarters: 20 },
      { shift: 2, quarters: 60 },
    ];
    const p = plan(rows);
    expect(normalisedMark(p, 1, 40)).toBe(p.overall.mean.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2));
  });
});
