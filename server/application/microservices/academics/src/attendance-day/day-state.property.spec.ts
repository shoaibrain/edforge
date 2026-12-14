import type { AttendancePolicy } from '@aibrains/shared-types';
import {
  AttendancePolicyUnavailableError,
  applySectionMutation,
  emptyDayState,
  isAttending,
  ownerOf,
  type DayState,
  type SectionMutation,
} from './day-state';

const SEED = 0x5eed1683;
const ITERATIONS = 300;
const KEY = { schoolId: 'school', studentId: 'stu', date: '2026-12-14', academicYearId: 'y1' };
const SECTIONS = ['sec-a', 'sec-b', 'sec-c'] as const;
const STATUSES = ['present', 'late', 'tardy', 'remote', 'half_day', 'early_departure', 'absent', 'excused'] as const;
const POLICIES: readonly AttendancePolicy[] = ['daily_presence', 'per_section_granular'];

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)];
}

function int(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function timestampFor(step: number): string {
  const totalMinutes = 8 * 60 + step;
  const hh = String(Math.floor(totalMinutes / 60)).padStart(2, '0');
  const mm = String(totalMinutes % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

function nextMutation(rng: () => number, state: DayState, step: number): SectionMutation {
  const roll = rng();
  const nonOwner = state.ownerSectionId
    ? SECTIONS.filter((s) => s !== state.ownerSectionId)
    : SECTIONS;

  if (roll < 0.25) {
    return { kind: 'clear', sectionId: pick(rng, SECTIONS) };
  }
  if (roll < 0.4 && state.ownerSectionId) {
    const status = pick(rng, ['late', 'excused'] as const);
    return { kind: 'set', sectionId: pick(rng, nonOwner), status, at: timestampFor(step) };
  }
  return {
    kind: 'set',
    sectionId: pick(rng, SECTIONS),
    status: pick(rng, STATUSES),
    at: timestampFor(step),
  };
}

function assertWithRepro(cond: boolean, message: string, seed: number, policy: string, seq: SectionMutation[]): void {
  if (!cond) {
    throw new Error(`${message}\nseed=${seed} policy=${policy}\nsequence=${JSON.stringify(seq)}`);
  }
}

describe('day-state randomized property tests (Part of #1683)', () => {
  for (const policy of POLICIES) {
    it(`preserves invariants across ${ITERATIONS} random sequences under ${policy}`, () => {
      const rng = mulberry32(SEED ^ (policy === 'daily_presence' ? 1 : 2));

      for (let i = 0; i < ITERATIONS; i++) {
        const length = int(rng, 1, 12);
        let state = emptyDayState(KEY, policy);
        const applied: SectionMutation[] = [];

        for (let step = 0; step < length; step++) {
          const m = nextMutation(rng, state, step);
          applied.push(m);
          const prev = state;
          const out = applySectionMutation(prev, m);
          const next = out.state;

          assertWithRepro(out.ok === true, 'applySectionMutation returned ok !== true', SEED, policy, applied);

          // 2. Version monotonicity
          assertWithRepro(next.version >= prev.version, `version decreased: ${prev.version} -> ${next.version}`, SEED, policy, applied);
          if (out.changed) {
            assertWithRepro(next.version === prev.version + 1, `expected version + 1 on change: ${prev.version} -> ${next.version}`, SEED, policy, applied);
          } else {
            assertWithRepro(next.version === prev.version, `expected same version on no-op: ${prev.version} -> ${next.version}`, SEED, policy, applied);
          }

          // 3. Idempotency
          const repeat = applySectionMutation(next, m);
          assertWithRepro(repeat.changed === false, 'repeat mutation was not a no-op', SEED, policy, applied);
          expect(repeat.state).toEqual(next);

          // 4. Weight bounds and no present without attending under daily_presence
          const attendingEntries = Object.entries(next.sections).filter(([, e]) => isAttending(e.status));
          if (next.schoolDay) {
            assertWithRepro(
              next.schoolDay.weight >= 0 && next.schoolDay.weight <= 1,
              `weight out of [0, 1]: ${next.schoolDay.weight}`,
              SEED,
              policy,
              applied,
            );
          }

          if (policy === 'daily_presence') {
            // 1. Exactly one owner = earliest attendingSince (ties by sectionId), or none
            if (attendingEntries.length > 0) {
              const expectedOwner = ownerOf(next.sections);
              assertWithRepro(
                next.ownerSectionId !== undefined && next.ownerSectionId === expectedOwner,
                `owner mismatch: got ${next.ownerSectionId}, expected ${expectedOwner}`,
                SEED,
                policy,
                applied,
              );
              assertWithRepro(
                isAttending(next.sections[next.ownerSectionId!]?.status ?? ''),
                `owner ${next.ownerSectionId} is not attending`,
                SEED,
                policy,
                applied,
              );
            } else {
              assertWithRepro(
                next.ownerSectionId === undefined,
                `expected no owner when none attending, got ${next.ownerSectionId}`,
                SEED,
                policy,
                applied,
              );
              assertWithRepro(
                next.schoolDay?.status !== 'present',
                `day marked present with no attending section: ${JSON.stringify(next.schoolDay)}`,
                SEED,
                policy,
                applied,
              );
            }

            // 5. #1659: non-owner write (even non-Late/Excused) records its own section mark without changing owner or schoolDay
            if (
              prev.ownerSectionId &&
              m.kind === 'set' &&
              m.sectionId !== prev.ownerSectionId &&
              m.status !== 'late' &&
              m.status !== 'tardy' &&
              m.status !== 'excused'
            ) {
              assertWithRepro(
                next.ownerSectionId === prev.ownerSectionId,
                `non-owner write changed owner: ${prev.ownerSectionId} -> ${next.ownerSectionId}`,
                SEED,
                policy,
                applied,
              );
              expect(next.schoolDay).toEqual(prev.schoolDay);
              expect(next.sections[m.sectionId]?.status).toBe(m.status);
            }

            // 6. Clearing the owner transfers ownership to next attending section
            if (m.kind === 'clear' && m.sectionId === prev.ownerSectionId) {
              const expectedOwner = ownerOf(next.sections);
              assertWithRepro(
                next.ownerSectionId === expectedOwner,
                `clearing owner did not transfer to ${expectedOwner}, got ${next.ownerSectionId}`,
                SEED,
                policy,
                applied,
              );
            }
          } else {
            assertWithRepro(
              next.ownerSectionId === undefined,
              `per_section_granular should have no owner, got ${next.ownerSectionId}`,
              SEED,
              policy,
              applied,
            );
          }

          state = next;
        }

        // 6b. Clearing everything returns to no owner and no schoolDay
        for (const sec of SECTIONS) {
          state = applySectionMutation(state, { kind: 'clear', sectionId: sec }).state;
        }
        assertWithRepro(state.ownerSectionId === undefined, 'expected no owner after clearing all sections', SEED, policy, applied);
        assertWithRepro(state.schoolDay === undefined, 'expected no schoolDay after clearing all sections', SEED, policy, applied);
      }
    });
  }

  it('refused mutations (invalid policy) never mutate state across random sequences', () => {
    const rng = mulberry32(SEED ^ 0xff);
    const badPolicies = [undefined, null, 'unknown', 'invalid_policy'] as unknown as AttendancePolicy[];

    for (let i = 0; i < 50; i++) {
      const base = emptyDayState(KEY, pick(rng, POLICIES));
      const seeded = applySectionMutation(base, { kind: 'set', sectionId: 'sec-a', status: 'present', at: '08:00' }).state;
      const badState: DayState = { ...seeded, policy: pick(rng, badPolicies) };
      const snapshot = structuredClone(badState);

      for (let step = 0; step < 5; step++) {
        const m = nextMutation(rng, seeded, step);
        expect(() => applySectionMutation(badState, m)).toThrow(AttendancePolicyUnavailableError);
        expect(badState).toEqual(snapshot);
      }
    }
  });
});
