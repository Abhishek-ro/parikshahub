import { Decimal } from 'decimal.js';

export const FORMULA_ID = 'zscore-population-v1';

const D = Decimal.clone({ precision: 50, rounding: Decimal.ROUND_HALF_UP });

export interface ShiftSums {
  shift: number;
  n: number;
  sumQuarters: bigint;
  sumSquares: bigint;
}

export interface Moments {
  n: number;
  mean: Decimal;
  sd: Decimal;
}

export interface NormalisationPlan {
  overall: Moments;
  shifts: Map<number, Moments>;
}

export function moments(n: number, sumQuarters: bigint, sumSquares: bigint): Moments {
  if (n <= 0) {
    return { n: 0, mean: new D(0), sd: new D(0) };
  }
  const count = new D(n);
  const sum = new D(sumQuarters.toString());
  const squares = new D(sumSquares.toString());
  const mean = sum.div(count).div(4);
  const varianceNumerator = count.mul(squares).minus(sum.mul(sum));
  const sd = varianceNumerator.lte(0) ? new D(0) : varianceNumerator.sqrt().div(count).div(4);
  return { n, mean, sd };
}

export function planNormalisation(sums: ShiftSums[]): NormalisationPlan {
  const shifts = new Map<number, Moments>();
  let n = 0;
  let sumQ = 0n;
  let sumSq = 0n;
  for (const s of sums) {
    shifts.set(s.shift, moments(s.n, s.sumQuarters, s.sumSquares));
    n += s.n;
    sumQ += s.sumQuarters;
    sumSq += s.sumSquares;
  }
  return { overall: moments(n, sumQ, sumSq), shifts };
}

export function normalisedMark(plan: NormalisationPlan, shift: number, quarters: number): string {
  const shiftMoments = plan.shifts.get(shift);
  if (!shiftMoments) {
    throw new Error(`no statistics for shift ${shift}`);
  }
  const raw = new D(quarters).div(4);
  let value: Decimal;
  if (shiftMoments.sd.isZero() || plan.overall.sd.isZero()) {
    value = plan.overall.mean;
  } else {
    value = plan.overall.mean.plus(plan.overall.sd.mul(raw.minus(shiftMoments.mean)).div(shiftMoments.sd));
  }
  return value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

export function decimalText(value: Decimal): string {
  return value.toString();
}
