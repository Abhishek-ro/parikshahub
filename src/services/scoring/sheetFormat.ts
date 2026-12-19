import { createHash } from 'node:crypto';

export const SHEET_MAGIC = 'PHSCAN1';
export const ROLL_PATTERN = /^PH26\d{7}$/;
export const MARKS = ['A', 'B', 'C', 'D'] as const;

export type Answer = 'A' | 'B' | 'C' | 'D' | null;
export type Mark = Answer | '?';

export interface DecodedSheet {
  roll: string | null;
  answers: Mark[];
}

export type Reading =
  | { kind: 'ok'; roll: string; answers: Answer[] }
  | { kind: 'review'; reason: 'ROLL_UNREADABLE' | 'SMUDGED_MARKS'; detail: string };

export class CorruptSheetError extends Error {}

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function encodeSheet(sheet: DecodedSheet): Buffer {
  const body = JSON.stringify({ roll: sheet.roll, answers: sheet.answers });
  return Buffer.from(`${SHEET_MAGIC}\n${body}\n#${digest(body)}\n`, 'utf8');
}

export function decodeSheet(bytes: Buffer): DecodedSheet {
  const text = bytes.toString('utf8');
  const lines = text.split('\n');
  if (lines.length < 4 || lines[0] !== SHEET_MAGIC) {
    throw new CorruptSheetError('not a scanned sheet: header missing');
  }
  const body = lines[1] ?? '';
  const trailer = lines[2] ?? '';
  if (!trailer.startsWith('#') || trailer.slice(1) !== digest(body)) {
    throw new CorruptSheetError('sheet data is damaged: trailer does not match');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new CorruptSheetError('sheet data is damaged: not readable');
  }
  const obj = parsed as { roll?: unknown; answers?: unknown };
  if (!Array.isArray(obj.answers) || obj.answers.length === 0 || obj.answers.length > 500) {
    throw new CorruptSheetError('sheet data is damaged: answer area missing');
  }
  const answers: Mark[] = [];
  for (const value of obj.answers) {
    if (value === null || value === '?' || (typeof value === 'string' && (MARKS as readonly string[]).includes(value))) {
      answers.push(value as Mark);
    } else {
      throw new CorruptSheetError('sheet data is damaged: unknown mark value');
    }
  }
  const roll = typeof obj.roll === 'string' ? obj.roll : null;
  return { roll, answers };
}

export function interpretSheet(sheet: DecodedSheet): Reading {
  if (sheet.roll === null || !ROLL_PATTERN.test(sheet.roll)) {
    return { kind: 'review', reason: 'ROLL_UNREADABLE', detail: 'roll number could not be read from the sheet' };
  }
  const smudged = sheet.answers.filter((a) => a === '?').length;
  if (smudged > 0) {
    return { kind: 'review', reason: 'SMUDGED_MARKS', detail: `${smudged} answer marks could not be read` };
  }
  return { kind: 'ok', roll: sheet.roll, answers: sheet.answers as Answer[] };
}
