/**
 * Day Routine Entity - Identity Service (#1692)
 *
 * A hostel or school routine laid around the school day. Never a bell period:
 * it takes no attendance, is not in the timetable, teacher load or Ed-Fi.
 *
 * Key: PK tenantId, SK SCHOOL#{schoolId}#ROUTINE#{routineId}
 */

import { BaseEntity } from './base.entity';

export interface DayRoutineBlock {
  name: string;
  startTime: string;
  endTime: string;
  kind: string;
}

export interface DayRoutine extends BaseEntity {
  entityType: 'DAY_ROUTINE';
  routineId: string;
  schoolId: string;
  name: string;
  scope: 'hostel' | 'school';
  gradeLevels?: string[];
  weekdays?: number[];
  effectiveDate: string;
  endDate?: string;
  blocks: DayRoutineBlock[];
  isActive: boolean;
}

export const DayRoutineKeyBuilder = {
  routine: (schoolId: string, routineId: string): string => `SCHOOL#${schoolId}#ROUTINE#${routineId}`,
  prefix: (schoolId: string): string => `SCHOOL#${schoolId}#ROUTINE#`,
};
