export interface ApplicantRow {
  id: string;
  full_name: string;
  date_of_birth: string;
  district_pref_1: string;
  district_pref_2: string;
  district_pref_3: string;
  needs_ground_floor: boolean;
  needs_scribe: boolean;
  waiver_eligible: boolean;
  status: string;
  applied_at: Date | null;
  phone?: string | null;
}

export function applicationCompletedPayload(
  row: ApplicantRow,
  feeStatus: 'PAID' | 'WAIVED',
): Record<string, unknown> {
  return {
    applicantId: row.id,
    fullName: row.full_name,
    dateOfBirth: row.date_of_birth,
    districtPreferences: [row.district_pref_1, row.district_pref_2, row.district_pref_3],
    needsGroundFloor: row.needs_ground_floor,
    needsScribe: row.needs_scribe,
    appliedAt: row.applied_at ? row.applied_at.toISOString() : null,
    feeStatus,
    phone: row.phone ?? null,
  };
}
