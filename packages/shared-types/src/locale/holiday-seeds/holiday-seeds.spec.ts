/**
 * Spec for the holiday-seed registry (C3.2 + Gate 1 SEED-01).
 *
 * Covers:
 *   - PABSON-NPL-2083 confirmed seed (4 archetype festival blocks × 21 block-days
 *     + 2 optional suggestedBreaks × 15 days + 13 single-day holidays).
 *   - PABSON-NPL-2084 provisional seed (status='provisional', 4 festival blocks,
 *     2 optional suggestedBreaks, 14 single-day holidays in 2027/2028 AD).
 *   - resolveHolidaySeed honors the fallback ladder (exact → country-generic → none).
 *   - listHolidaySeedKeys enumerates every shipped seed.
 *   - expandHolidaySeedToLocaleHolidays expands blocks + singleDay and omits suggestedBreaks.
 */

import {
  HOLIDAY_SEEDS,
  expandHolidaySeedToLocaleHolidays,
  listHolidaySeedKeys,
  resolveHolidaySeed,
  validateHolidaySeedProvenance,
} from './index';
import { holidaySeedSchema } from '../../schemas/identity/holiday-seed.schema';

describe('HOLIDAY_SEEDS registry', () => {
  it('ships PABSON-NPL-2083 and provisional PABSON-NPL-2084 seeds', () => {
    expect(listHolidaySeedKeys()).toEqual([
      { archetype: 'PABSON', region: 'NPL', bsYear: 2083 },
      { archetype: 'PABSON', region: 'NPL', bsYear: 2084 },
    ]);
  });

  it('every shipped seed validates against holidaySeedSchema', () => {
    for (const seed of Object.values(HOLIDAY_SEEDS)) {
      const parsed = holidaySeedSchema.safeParse(seed);
      expect(parsed.success).toBe(true);
    }
  });

  it('PABSON-NPL-2083 has confirmed provenance and separates school vacations into suggestedBreaks', () => {
    const seed = HOLIDAY_SEEDS['PABSON:NPL:2083'];
    expect(seed.source).toEqual({
      seedId: 'PABSON:NPL:2083',
      version: '2083.1',
      status: 'confirmed',
    });
    expect(seed.totals).toEqual({
      blocks: 4,
      singleDay: 13,
      blockDays: 21,
      suggestedBreaks: 2,
      suggestedBreakDays: 15,
    });
    expect(seed.blocks).toHaveLength(4);
    expect(seed.blocks.every((b) => b.category !== 'school_specific')).toBe(true);
    expect(seed.suggestedBreaks).toHaveLength(2);
    expect(seed.suggestedBreaks!.map((b) => b.name)).toEqual([
      'Summer Vacation',
      'Winter Vacation',
    ]);
    expect(seed.singleDay).toHaveLength(13);
  });

  it('PABSON-NPL-2084 is marked provisional and covers BS 2084 (2027-04-14..2028-04-12 AD)', () => {
    const seed = HOLIDAY_SEEDS['PABSON:NPL:2084'];
    expect(seed).toBeDefined();
    expect(seed.source).toEqual({
      seedId: 'PABSON:NPL:2084',
      version: '2084.0-provisional',
      status: 'provisional',
    });
    expect(seed.totals).toEqual({
      blocks: 4,
      singleDay: 14,
      blockDays: 21,
      suggestedBreaks: 2,
      suggestedBreakDays: 15,
    });
    expect(seed.blocks).toHaveLength(4);
    expect(seed.suggestedBreaks).toHaveLength(2);
    expect(seed.singleDay).toHaveLength(14);

    for (const b of [...seed.blocks, ...(seed.suggestedBreaks ?? [])]) {
      expect(b.startDate >= '2027-04-14' && b.endDate <= '2028-04-12').toBe(true);
      expect(b.startDate <= b.endDate).toBe(true);
      expect(b.eventType).toBe('break');
    }
    for (const h of seed.singleDay) {
      expect(h.date >= '2027-04-14' && h.date <= '2028-04-12').toBe(true);
      expect(h.eventType).toBe('holiday');
    }
  });

  it('every block has start ≤ end and is in 2026/2027 AD for BS 2083', () => {
    const seed = HOLIDAY_SEEDS['PABSON:NPL:2083'];
    for (const b of [...seed.blocks, ...(seed.suggestedBreaks ?? [])]) {
      expect(b.startDate).toMatch(/^20(26|27)-\d{2}-\d{2}$/);
      expect(b.endDate).toMatch(/^20(26|27)-\d{2}-\d{2}$/);
      expect(b.startDate <= b.endDate).toBe(true);
      expect(b.eventType).toBe('break');
    }
  });

  it('every single-day holiday is a valid AD date in 2026/2027 for BS 2083', () => {
    const seed = HOLIDAY_SEEDS['PABSON:NPL:2083'];
    for (const h of seed.singleDay) {
      expect(h.date).toMatch(/^20(26|27)-\d{2}-\d{2}$/);
      expect(h.eventType).toBe('holiday');
      const [, m, d] = h.date.split('-').map(Number);
      expect(m).toBeGreaterThanOrEqual(1);
      expect(m).toBeLessThanOrEqual(12);
      expect(d).toBeGreaterThanOrEqual(1);
      expect(d).toBeLessThanOrEqual(31);
    }
  });

  it('includes Dashain as the first multi-day block in 2083 and 2084', () => {
    const dashain2083 = HOLIDAY_SEEDS['PABSON:NPL:2083'].blocks.find((b) => b.name === 'Dashain');
    expect(dashain2083).toBeDefined();
    expect(dashain2083!.startDate).toBe('2026-10-18'); // BS 2083/07/01

    const dashain2084 = HOLIDAY_SEEDS['PABSON:NPL:2084'].blocks.find((b) => b.name === 'Dashain');
    expect(dashain2084).toBeDefined();
    expect(dashain2084!.startDate).toBe('2027-10-05');
  });

  it('expandHolidaySeedToLocaleHolidays expands blocks + singleDay with provenance and omits suggestedBreaks', () => {
    const expanded2083 = expandHolidaySeedToLocaleHolidays(HOLIDAY_SEEDS['PABSON:NPL:2083']);
    // 21 block days + 13 single-day = 34 unique dates; Summer/Winter Vacation excluded
    expect(expanded2083).toHaveLength(34);
    expect(expanded2083.some((h) => h.name === 'Summer Vacation')).toBe(false);
    expect(expanded2083.some((h) => h.name === 'Winter Vacation')).toBe(false);
    expect(expanded2083.find((h) => h.date === '2026-10-18')).toMatchObject({
      name: 'Dashain',
      source: { seedId: 'PABSON:NPL:2083', status: 'confirmed' },
    });

    const expanded2084 = expandHolidaySeedToLocaleHolidays(HOLIDAY_SEEDS['PABSON:NPL:2084']);
    expect(expanded2084).toHaveLength(35); // 21 block days + 14 single-day
    expect(expanded2084.every((h) => h.source.status === 'provisional')).toBe(true);
  });
});

describe('resolveHolidaySeed', () => {
  it("returns 'exact' for (PABSON, NPL, 2083) and (PABSON, NPL, 2084)", () => {
    const r2083 = resolveHolidaySeed('PABSON', 'NPL', 2083);
    expect(r2083.appliedFallback).toBe('exact');
    expect(r2083.seed).toBe(HOLIDAY_SEEDS['PABSON:NPL:2083']);

    const r2084 = resolveHolidaySeed('PABSON', 'NPL', 2084);
    expect(r2084.appliedFallback).toBe('exact');
    expect(r2084.seed).toBe(HOLIDAY_SEEDS['PABSON:NPL:2084']);
    expect(r2084.seed?.source.status).toBe('provisional');
  });

  it('is case-insensitive on archetype + region', () => {
    expect(resolveHolidaySeed('pabson', 'npl', 2083).appliedFallback).toBe('exact');
    expect(resolveHolidaySeed('pabson', 'npl', 2084).appliedFallback).toBe('exact');
  });

  it("returns 'none' for an unknown archetype + unknown country fallback", () => {
    const r = resolveHolidaySeed('PABSON', 'XYZ', 2083);
    expect(r.appliedFallback).toBe('none');
    expect(r.seed).toBeNull();
  });

  it("#1638 B2: with no region, an archetype resolves to its own seed for the year", () => {
    expect(resolveHolidaySeed('PABSON', null, 2083)).toEqual({ seed: HOLIDAY_SEEDS['PABSON:NPL:2083'], appliedFallback: 'exact' });
    expect(resolveHolidaySeed('pabson', undefined, 2084).seed).toBe(HOLIDAY_SEEDS['PABSON:NPL:2084']);
  });

  it("returns 'none' with no region when the archetype ships two seeds for the year, never picking one", () => {
    const key = 'PABSON:IND:2083';
    HOLIDAY_SEEDS[key] = { ...HOLIDAY_SEEDS['PABSON:NPL:2083'], region: 'IND' };
    try {
      expect(resolveHolidaySeed('PABSON', null, 2083)).toEqual({ seed: null, appliedFallback: 'none' });
      expect(resolveHolidaySeed('PABSON', 'IND', 2083)).toEqual({ seed: HOLIDAY_SEEDS[key], appliedFallback: 'exact' });
    } finally {
      delete HOLIDAY_SEEDS[key];
    }
    expect(resolveHolidaySeed('PABSON', null, 2083).seed).toBe(HOLIDAY_SEEDS['PABSON:NPL:2083']);
  });

  it("returns 'none' with no region for an archetype with no seed that year, or no archetype at all", () => {
    expect(resolveHolidaySeed('PABSON', null, 2085)).toEqual({ seed: null, appliedFallback: 'none' });
    expect(resolveHolidaySeed('GENERIC', null, 2083).appliedFallback).toBe('none');
    expect(resolveHolidaySeed(null, null, 2083).appliedFallback).toBe('none');
  });

  it("returns 'none' for an unsupported BS year (no seed shipped yet)", () => {
    const r = resolveHolidaySeed('PABSON', 'NPL', 2085);
    expect(r.appliedFallback).toBe('none');
    expect(r.seed).toBeNull();
  });

  it("would return 'country' if a GENERIC:NPL:YYYY seed were registered", () => {
    const r = resolveHolidaySeed('CBSE_IN', 'NPL', 2083);
    expect(r.appliedFallback).toBe('none');
  });
});

describe('validateHolidaySeedProvenance (S2)', () => {
  it('accepts canonical PABSON:NPL:2083 and PABSON:NPL:2084 provenance', () => {
    expect(validateHolidaySeedProvenance(HOLIDAY_SEEDS['PABSON:NPL:2083'].source)).toEqual({
      valid: true,
      canonical: HOLIDAY_SEEDS['PABSON:NPL:2083'].source,
    });
    expect(validateHolidaySeedProvenance(HOLIDAY_SEEDS['PABSON:NPL:2084'].source)).toEqual({
      valid: true,
      canonical: HOLIDAY_SEEDS['PABSON:NPL:2084'].source,
    });
  });

  it('rejects unknown seedId, mismatched version, and forged confirmed status on provisional seed', () => {
    expect(
      validateHolidaySeedProvenance({ seedId: 'UNKNOWN:SEED:9999', version: '1.0', status: 'confirmed' }),
    ).toMatchObject({ valid: false, reason: 'UNKNOWN_SEED_ID' });

    expect(
      validateHolidaySeedProvenance({ seedId: 'PABSON:NPL:2084', version: 'made-up', status: 'provisional' }),
    ).toMatchObject({ valid: false, reason: 'VERSION_MISMATCH' });

    expect(
      validateHolidaySeedProvenance({
        seedId: 'PABSON:NPL:2084',
        version: '2084.0-provisional',
        status: 'confirmed',
      }),
    ).toMatchObject({ valid: false, reason: 'STATUS_MISMATCH' });
  });
});
