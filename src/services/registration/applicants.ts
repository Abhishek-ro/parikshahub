import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Clock } from '../../common/clock.js';
import { tx, type Pool } from '../../common/db.js';
import { addEvent } from '../../common/outbox.js';
import { applicationCompletedPayload, type ApplicantRow } from './events.js';

export const PRODUCER = 'registration';

export const registerSchema = z
  .object({
    fullName: z.string().min(1).max(200),
    dateOfBirth: z.iso.date(),
    email: z.email().optional(),
    phone: z.string().min(5).max(20).optional(),
    districtPreferences: z.tuple([z.string().min(1), z.string().min(1), z.string().min(1)]),
    needsGroundFloor: z.boolean().default(false),
    needsScribe: z.boolean().default(false),
    waiverEligible: z.boolean().default(false),
  })
  .refine((v) => new Set(v.districtPreferences).size === 3, {
    message: 'district preferences must be three different districts',
  });

export type RegisterInput = z.infer<typeof registerSchema>;

export async function registerApplicant(
  pool: Pool,
  clock: Clock,
  input: RegisterInput,
): Promise<{ applicantId: string; status: string }> {
  const applicantId = randomUUID();
  const now = clock.now();
  const status = input.waiverEligible ? 'COMPLETE' : 'REGISTERED';
  await tx(pool, async (client) => {
    const inserted = await client.query<ApplicantRow>(
      `INSERT INTO applicants
         (id, full_name, date_of_birth, email, phone, district_pref_1, district_pref_2, district_pref_3,
          needs_ground_floor, needs_scribe, waiver_eligible, status, applied_at, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13)
       RETURNING *`,
      [
        applicantId,
        input.fullName,
        input.dateOfBirth,
        input.email ?? null,
        input.phone ?? null,
        input.districtPreferences[0],
        input.districtPreferences[1],
        input.districtPreferences[2],
        input.needsGroundFloor,
        input.needsScribe,
        input.waiverEligible,
        status,
        now,
      ],
    );
    await addEvent(
      client,
      PRODUCER,
      { type: 'ApplicantRegistered', aggregateId: applicantId, payload: { applicantId } },
      now,
    );
    if (input.waiverEligible) {
      await addEvent(
        client,
        PRODUCER,
        { type: 'FeeWaived', aggregateId: applicantId, payload: { applicantId } },
        now,
      );
      const row = inserted.rows[0];
      if (row) {
        await addEvent(
          client,
          PRODUCER,
          {
            type: 'ApplicationCompleted',
            aggregateId: applicantId,
            payload: applicationCompletedPayload(row, 'WAIVED'),
          },
          now,
        );
      }
    }
  });
  return { applicantId, status };
}
