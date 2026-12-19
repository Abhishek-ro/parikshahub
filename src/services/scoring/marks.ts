import type { Answer } from './sheetFormat.js';

export const CORRECT_QUARTERS = 4;
export const WRONG_QUARTERS = -1;
export const DROPPED_QUARTERS = 4;

export interface KeyRow {
  answer: 'A' | 'B' | 'C' | 'D' | null;
  dropped: boolean;
}

export interface ScoreResult {
  quarters: number;
  correct: number;
  wrong: number;
  blank: number;
  dropped: number;
  awards: number[];
}

export class ScoreShapeError extends Error {}

export function scoreAnswers(answers: Answer[], key: KeyRow[]): ScoreResult {
  if (answers.length !== key.length) {
    throw new ScoreShapeError(`sheet has ${answers.length} answers but the key has ${key.length} questions`);
  }
  const result: ScoreResult = { quarters: 0, correct: 0, wrong: 0, blank: 0, dropped: 0, awards: [] };
  for (let i = 0; i < key.length; i += 1) {
    const row = key[i] as KeyRow;
    const given = answers[i] ?? null;
    let award: number;
    if (row.dropped) {
      award = DROPPED_QUARTERS;
      result.dropped += 1;
    } else if (given === null) {
      award = 0;
      result.blank += 1;
    } else if (given === row.answer) {
      award = CORRECT_QUARTERS;
      result.correct += 1;
    } else {
      award = WRONG_QUARTERS;
      result.wrong += 1;
    }
    result.quarters += award;
    result.awards.push(award);
  }
  return result;
}
