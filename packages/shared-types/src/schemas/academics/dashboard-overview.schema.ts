/**
 * #2404 — `GET /academics/dashboard/overview?include=families`: households
 * with a child enrolled on the day. Absent without the include or when a
 * read fails.
 */
import { z } from 'zod';

export const dashboardOverviewFamilyCountSchema = z.object({
  familyCount: z.number().int().nonnegative().optional(),
});
export type DashboardOverviewFamilyCount = z.infer<typeof dashboardOverviewFamilyCountSchema>;
