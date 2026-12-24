import { z } from 'zod';
import { createZodDto } from 'nestjs-zod';

/** #2381 — the body of PUT /academics/exams/:examId/results-schedule. */
export const SetResultsScheduleBody = z.object({
  /** ISO 8601 with a time zone, e.g. 2027-03-01T09:00:00+05:45; must be in the future. */
  publishAt: z.string().datetime({ offset: true }),
  /** Passed to each card's publish, as the manual bulk publish's notes are. */
  notes: z.string().trim().max(500).optional(),
}).strict();

export class SetResultsScheduleDto extends createZodDto(SetResultsScheduleBody) {}
