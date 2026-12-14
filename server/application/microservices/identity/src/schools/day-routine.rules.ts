import { isGradeInList } from '@aibrains/shared-types';
import type { DayRoutine, DayRoutineBlock } from '../common/entities/day-routine.entity';

const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** A block as same-day segments; one that crosses midnight is split at 24:00. */
function segments(b: DayRoutineBlock): Array<[number, number]> {
  const s = minutes(b.startTime);
  const e = minutes(b.endTime);
  return s < e ? [[s, e]] : [[s, 1440], [0, e]];
}

/** The first pair of blocks that share time, treating the day as a circle. */
export function findOverlappingBlocks(blocks: DayRoutineBlock[]): [DayRoutineBlock, DayRoutineBlock] | undefined {
  const all = blocks.flatMap((block) => segments(block).map(([s, e]) => ({ block, s, e }))).sort((a, b) => a.s - b.s);
  for (let i = 1; i < all.length; i++) {
    if (all[i].s < all[i - 1].e) return [all[i - 1].block, all[i].block];
  }
  return undefined;
}

export function routineAppliesOn(r: Pick<DayRoutine, 'effectiveDate' | 'endDate' | 'weekdays' | 'gradeLevels' | 'isActive'>, date: string, gradeLevel?: string): boolean {
  if (r.isActive === false || r.effectiveDate > date || (r.endDate && r.endDate < date)) return false;
  if (r.weekdays?.length && !r.weekdays.includes(new Date(`${date}T00:00:00Z`).getUTCDay())) return false;
  if (r.gradeLevels?.length && (!gradeLevel || !isGradeInList(gradeLevel, r.gradeLevels))) return false;
  return true;
}

export const startOrder = (a: DayRoutineBlock, b: DayRoutineBlock) => a.startTime.localeCompare(b.startTime);
