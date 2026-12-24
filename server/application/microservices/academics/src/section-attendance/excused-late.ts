import { BadRequestException } from '@nestjs/common';

export const isLate = (status: string) => status === 'late' || status === 'tardy';

/** #2554: a late mark's excused flag after a save. A save that says nothing keeps what a late mark has. */
export const excusedAfter = (status: string, requested: boolean | undefined, stored?: boolean) =>
  isLate(status) && (requested ?? stored === true);

/** An absence says it is excused through its status (#2553). */
export function assertExcusedOnLateOnly(status: string, excused: boolean | undefined): void {
  if (excused && !isLate(status)) {
    throw new BadRequestException({
      code: 'ATTENDANCE_EXCUSED_NEEDS_LATE',
      message: 'Only a late mark takes `excused`. For an excused absence, use the status `excused`.',
    });
  }
}
