import { z } from 'zod';

export const HEALTH_ALERT_MAX = 60;

/** `PUT /academics/students/:id/health-alert`; an empty `alert` removes it. */
export const setHealthAlertSchema = z
  .object({
    schoolId: z.string().uuid(),
    alert: z.string().trim().max(HEALTH_ALERT_MAX),
    /** `updatedAt` of the written alert the nurse saw, null if none. A mismatch is 409; omitted: last write wins. */
    expectedUpdatedAt: z.string().nullable().optional(),
  })
  .strict();
export type SetHealthAlertDto = z.infer<typeof setHealthAlertSchema>;

export const healthAlertSchema = z.object({
  studentId: z.string(),
  studentName: z.string(),
  alert: z.string(),
  /** `record`: the nurse has not written one yet and this is the recorded allergy list. */
  source: z.enum(['nurse', 'record']),
  updatedAt: z.string().optional(),
  updatedByName: z.string().optional(),
});
export type HealthAlertDto = z.infer<typeof healthAlertSchema>;

/** `GET /academics/schools/:schoolId/health-alerts`: the students the caller looks after who have an alert. */
export const healthAlertListResponseSchema = z.object({ items: z.array(healthAlertSchema) });
export type HealthAlertListResponseDto = z.infer<typeof healthAlertListResponseSchema>;
