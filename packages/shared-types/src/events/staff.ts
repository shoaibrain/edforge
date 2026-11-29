import { z } from 'zod';

import { baseEventSchema } from './base';

// Identity publishes these PascalCase types; the analytics aggregator keys on
// the literal 'StaffCreated', so the names are registered as emitted.
export const staffCreatedSchema = baseEventSchema.extend({
  eventType: z.literal('StaffCreated'),
  staffId: z.string().min(1),
  staffUniqueId: z.string().optional(),
  name: z.string().optional(),
  email: z.string().optional(),
  role: z.string().min(1),
  schoolId: z.string().min(1),
});

export const staffAssignedSchema = baseEventSchema.extend({
  eventType: z.literal('StaffAssigned'),
  staffId: z.string().min(1),
  schoolId: z.string().min(1),
  assignmentId: z.string().min(1),
  role: z.string().min(1),
});

export type StaffCreatedEvent = z.infer<typeof staffCreatedSchema>;
export type StaffAssignedEvent = z.infer<typeof staffAssignedSchema>;
