export type VaccineType = "RABIES" | "DHPP" | "BORDETELLA" | "FVRCP" | "OTHER";

export interface VaccineRecord {
  type: VaccineType;
  /** YYYY-MM-DD */
  expiresOn: string;
  verified: boolean;
}

export interface VaccineCheck {
  ok: boolean;
  missing: VaccineType[];
  expired: VaccineType[];
  unverified: VaccineType[];
}

/** For each required type: no record → missing; every record expires before `onDate` → expired; only unverified valid records → unverified. ok = all three empty. A record expiring on `onDate` is valid. */
export function checkVaccines(
  required: readonly VaccineType[],
  records: readonly VaccineRecord[],
  onDate: string,
): VaccineCheck {
  const missing: VaccineType[] = [];
  const expired: VaccineType[] = [];
  const unverified: VaccineType[] = [];
  for (const type of required) {
    const ofType = records.filter((r) => r.type === type);
    if (ofType.length === 0) {
      missing.push(type);
      continue;
    }
    const valid = ofType.filter((r) => r.expiresOn >= onDate);
    if (valid.length === 0) expired.push(type);
    else if (!valid.some((r) => r.verified)) unverified.push(type);
  }
  return {
    ok: missing.length === 0 && expired.length === 0 && unverified.length === 0,
    missing,
    expired,
    unverified,
  };
}
