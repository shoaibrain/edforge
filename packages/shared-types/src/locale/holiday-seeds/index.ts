/**
 * Archetype-aware holiday seed registry — Sprint C3.2.
 *
 * Seeds are AD-dated holiday lists curated per (archetype, region,
 * bsYear). The first instance — PABSON / NPL / BS 2083 — is generated
 * from the canonical PABSON Saraswati pilot fixture
 * (`packages/pilot-fixtures/pilots/pabson-saraswati-bs-2083/holidays-consolidated.json`)
 * via `bsToGregorian`. Operators apply a seed via the new
 * `GET /holiday-seeds?archetype=&year=` endpoint (C3.3) and pipe the
 * result into `generate-calendar` (C3.6 / C3.8).
 *
 * Adding a new seed = add a JSON file next to this one + register it
 * in `HOLIDAY_SEEDS`. No service-layer branching.
 *
 * Fallback semantics in `resolveHolidaySeed`:
 *   1. exact (archetype, region, year) match → that seed; with no region,
 *      the archetype's own seed for the year when it ships exactly one
 *      (an archetype is one governance body, so one country)
 *   2. else (region, year) generic-country match → that seed
 *   3. else null (caller decides — typically empty response)
 *
 * The endpoint returns the seed plus an `appliedFallback` field so
 * the operator UI can show "Using country defaults" vs "Using PABSON
 * curated list".
 */

import pabsonNpl2083 from './pabson-npl-2083.json';
import pabsonNpl2084 from './pabson-npl-2084.json';

// ----------------------------------------------------------------------------
// Types (string-literal unions — no Zod runtime cost at the locale layer)
// ----------------------------------------------------------------------------

export type HolidaySeedCategory = 'religious' | 'national' | 'school_specific';
export type HolidaySeedSource = string; // free-form provenance string
export type HolidaySeedStatusLiteral = 'provisional' | 'confirmed';

export interface HolidaySeedProvenanceInfo {
  seedId: string;
  version: string;
  status: HolidaySeedStatusLiteral;
}

export interface HolidaySeedSingleDay {
  /** AD date, YYYY-MM-DD */
  date: string;
  name: string;
  category: HolidaySeedCategory;
  source: HolidaySeedSource;
  /** Always `'holiday'` for single-day entries. */
  eventType: 'holiday';
}

export interface HolidaySeedBlock {
  /** AD date, YYYY-MM-DD */
  startDate: string;
  /** AD date, YYYY-MM-DD (inclusive) */
  endDate: string;
  name: string;
  category: HolidaySeedCategory;
  source: HolidaySeedSource;
  /** Always `'break'` for multi-day entries. */
  eventType: 'break';
}

export interface HolidaySeed {
  archetype: string;
  region: string;
  academicYearLabel: string;
  bsYear: number;
  source: HolidaySeedProvenanceInfo;
  generatedFrom: string;
  notes: string;
  totals: {
    blocks: number;
    singleDay: number;
    blockDays: number;
    suggestedBreaks?: number;
    suggestedBreakDays?: number;
  };
  blocks: HolidaySeedBlock[];
  suggestedBreaks?: HolidaySeedBlock[];
  singleDay: HolidaySeedSingleDay[];
}

export interface ExpandedSeedHoliday {
  date: string;
  name: string;
  eventType: 'holiday' | 'break';
  source: HolidaySeedProvenanceInfo;
}

// ----------------------------------------------------------------------------
// Registry — keyed by `${archetype}:${region}:${bsYear}` uppercased
// ----------------------------------------------------------------------------

const seedKey = (archetype: string, region: string, bsYear: number): string =>
  `${archetype.toUpperCase()}:${region.toUpperCase()}:${bsYear}`;

export const HOLIDAY_SEEDS: Record<string, HolidaySeed> = {
  [seedKey('PABSON', 'NPL', 2083)]: pabsonNpl2083 as HolidaySeed,
  [seedKey('PABSON', 'NPL', 2084)]: pabsonNpl2084 as HolidaySeed,
};

/**
 * Expand a HolidaySeed's archetype festival blocks + singleDay entries into
 * flat per-day holiday rows sorted by date. Intentionally excludes
 * `suggestedBreaks` (school-specific vacations are optional picks, not
 * archetype defaults).
 */
export function expandHolidaySeedToLocaleHolidays(seed: HolidaySeed): ExpandedSeedHoliday[] {
  const byDate = new Map<string, ExpandedSeedHoliday>();

  for (const b of seed.blocks) {
    const start = new Date(`${b.startDate}T12:00:00Z`);
    const end = new Date(`${b.endDate}T12:00:00Z`);
    for (const d = new Date(start); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
      const dateStr = d.toISOString().split('T')[0];
      byDate.set(dateStr, {
        date: dateStr,
        name: b.name,
        eventType: 'holiday',
        source: seed.source,
      });
    }
  }

  for (const h of seed.singleDay) {
    byDate.set(h.date, {
      date: h.date,
      name: h.name,
      eventType: h.eventType,
      source: seed.source,
    });
  }

  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

// ----------------------------------------------------------------------------
// Resolution
// ----------------------------------------------------------------------------

export interface ResolvedHolidaySeed {
  /** The seed used to satisfy the request. Null when no fallback exists. */
  seed: HolidaySeed | null;
  /**
   * Resolution path the loader took:
   *   - 'exact'  — exact (archetype, region, year) match
   *   - 'country' — fell back to country-generic seed for the same year
   *   - 'none'   — no match; seed is null
   */
  appliedFallback: 'exact' | 'country' | 'none';
}

/**
 * Resolve a holiday seed honoring archetype precedence, with a
 * country-generic fallback if no archetype-specific seed exists.
 *
 * Pure — no I/O. Safe to call at CDK synth time or in the request
 * path. Region is normalized to upper-case ISO-3 (e.g., 'NPL', 'IND',
 * 'USA') so callers can pass mixed-case without surprises.
 */
export function resolveHolidaySeed(
  archetype: string | null | undefined,
  region: string | null | undefined,
  bsYear: number,
): ResolvedHolidaySeed {
  if (region && archetype) {
    const exact = HOLIDAY_SEEDS[seedKey(archetype, region, bsYear)];
    if (exact) return { seed: exact, appliedFallback: 'exact' };
  }
  if (!region && archetype) {
    const own = Object.values(HOLIDAY_SEEDS).filter(
      (s) => s.archetype.toUpperCase() === archetype.toUpperCase() && s.bsYear === bsYear,
    );
    if (own.length === 1) return { seed: own[0], appliedFallback: 'exact' };
  }
  if (region) {
    // Generic country fallback — keyed by archetype='GENERIC' so adopters
    // can ship `GENERIC:NPL:2083` to cover any tenant in Nepal without
    // a PABSON-specific seed.
    const country = HOLIDAY_SEEDS[seedKey('GENERIC', region, bsYear)];
    if (country) return { seed: country, appliedFallback: 'country' };
  }
  return { seed: null, appliedFallback: 'none' };
}

export interface HolidaySeedProvenanceValidationResult {
  valid: boolean;
  canonical?: HolidaySeedProvenanceInfo;
  reason?: 'UNKNOWN_SEED_ID' | 'VERSION_MISMATCH' | 'STATUS_MISMATCH';
  message?: string;
}

/**
 * Validate a client-supplied holiday-seed provenance tuple against the
 * server's canonical `HOLIDAY_SEEDS` registry (S2). Prevents clients from
 * fabricating seed IDs, versions, or stamping `status: 'confirmed'` onto a
 * seed that is still provisional.
 */
export function validateHolidaySeedProvenance(
  source: HolidaySeedProvenanceInfo,
): HolidaySeedProvenanceValidationResult {
  const seed =
    HOLIDAY_SEEDS[source.seedId] ??
    Object.values(HOLIDAY_SEEDS).find((s) => s.source.seedId === source.seedId);

  if (!seed) {
    return {
      valid: false,
      reason: 'UNKNOWN_SEED_ID',
      message: `Unknown holiday seedId "${source.seedId}".`,
    };
  }
  if (source.version !== seed.source.version) {
    return {
      valid: false,
      canonical: seed.source,
      reason: 'VERSION_MISMATCH',
      message:
        `Holiday seed "${source.seedId}" version "${source.version}" does not match ` +
        `canonical version "${seed.source.version}".`,
    };
  }
  if (source.status !== seed.source.status) {
    return {
      valid: false,
      canonical: seed.source,
      reason: 'STATUS_MISMATCH',
      message:
        `Holiday seed "${source.seedId}" status "${source.status}" does not match ` +
        `canonical status "${seed.source.status}".`,
    };
  }
  return {
    valid: true,
    canonical: { ...seed.source },
  };
}

/**
 * List the (archetype, region, bsYear) keys this build ships seeds
 * for. Used by `GET /holiday-seeds` when called with no query params,
 * and by AdminWeb to render a picker.
 */
export function listHolidaySeedKeys(): Array<{
  archetype: string;
  region: string;
  bsYear: number;
}> {
  return Object.values(HOLIDAY_SEEDS).map((s) => ({
    archetype: s.archetype,
    region: s.region,
    bsYear: s.bsYear,
  }));
}
