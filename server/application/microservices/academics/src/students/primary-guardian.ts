/**
 * #514 — the one place the primary-guardian default lives. A guardian list
 * with nobody marked primary makes the first guardian primary. The flag can't
 * be read as "omitted" by the time it reaches the service (the guardian schema
 * and the DTO mapper both default it to `false`), so the rule keys on "no
 * guardian is primary" instead of on an omitted flag.
 */
export function withPrimaryGuardian<G extends { isPrimary?: boolean }>(guardians: G[]): G[] {
  if (guardians.length === 0 || guardians.some((g) => g.isPrimary === true)) return guardians;
  return guardians.map((g, i) => ({ ...g, isPrimary: i === 0 }));
}
