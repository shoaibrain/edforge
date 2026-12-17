/**
 * #1947 — residential life (a hostel, boarding house or dorm), market-neutral.
 * A residence has rooms, a room has beds (places), and a residency is a dated
 * stay of an existing student in one bed. Words such as "hostel" or "warden"
 * are display labels, never keys.
 */
import { z } from 'zod';
import { dateSchema } from '../common';
import { genderSchema } from './student.schema';

export const RESIDENCE_ROOM_STATUSES = ['available', 'maintenance'] as const;
export const RESIDENCY_STATUSES = ['active', 'ended'] as const;
export const RESIDENCE_ROOM_MAX_BEDS = 60;

const name = z.string().trim().min(1).max(80);
const bedLabel = z.string().trim().min(1).max(20);

export const createResidenceSchema = z.object({
  name,
  /** Who may live here, as data (for example only girls); absent means anyone. */
  restrictedTo: z.array(genderSchema).min(1).max(4).optional(),
  notes: z.string().trim().max(500).optional(),
});
export type CreateResidenceDto = z.infer<typeof createResidenceSchema>;

export const updateResidenceSchema = createResidenceSchema
  .extend({ restrictedTo: z.array(genderSchema).max(4).optional(), isActive: z.boolean().optional() })
  .partial()
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to change' });
export type UpdateResidenceDto = z.infer<typeof updateResidenceSchema>;

export const saveResidenceRoomSchema = z.object({
  name,
  /** Bed (place) labels in the room, unique within it. */
  beds: z
    .array(bedLabel)
    .min(1)
    .max(RESIDENCE_ROOM_MAX_BEDS)
    .refine((b) => new Set(b.map((x) => x.toUpperCase())).size === b.length, { message: 'Bed labels must be unique in the room' }),
  status: z.enum(RESIDENCE_ROOM_STATUSES).default('available'),
});
export type SaveResidenceRoomDto = z.infer<typeof saveResidenceRoomSchema>;

const place = {
  residenceId: z.string().uuid(),
  roomId: z.string().uuid(),
  bed: bedLabel,
};

export const startResidencySchema = z.object({
  studentId: z.string().uuid(),
  ...place,
  startDate: dateSchema,
  reason: z.string().trim().max(300).optional(),
});
export type StartResidencyDto = z.infer<typeof startResidencySchema>;

export const moveResidencySchema = z.object({
  ...place,
  /** The first night in the new bed; the old stay ends the day before or the same day. */
  date: dateSchema,
  reason: z.string().trim().max(300).optional(),
});
export type MoveResidencyDto = z.infer<typeof moveResidencySchema>;

export const endResidencySchema = z.object({
  endDate: dateSchema,
  reason: z.string().trim().max(300).optional(),
});
export type EndResidencyDto = z.infer<typeof endResidencySchema>;

export const listResidenciesQuerySchema = z.object({
  status: z.enum([...RESIDENCY_STATUSES, 'all']).default('active'),
  studentId: z.string().uuid().optional(),
  residenceId: z.string().uuid().optional(),
});
export type ListResidenciesQueryDto = z.infer<typeof listResidenciesQuerySchema>;

export const residenceResponseSchema = z.object({
  residenceId: z.string(),
  schoolId: z.string(),
  name: z.string(),
  restrictedTo: z.array(genderSchema).optional(),
  notes: z.string().optional(),
  isActive: z.boolean(),
  rooms: z.number().int(),
  beds: z.number().int(),
  occupied: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ResidenceResponseDto = z.infer<typeof residenceResponseSchema>;

export const residenceRoomResponseSchema = z.object({
  roomId: z.string(),
  residenceId: z.string(),
  name: z.string(),
  status: z.enum(RESIDENCE_ROOM_STATUSES),
  beds: z.array(z.object({
    bed: z.string(),
    residencyId: z.string().optional(),
    studentId: z.string().optional(),
    studentName: z.string().optional(),
  })),
});
export type ResidenceRoomResponseDto = z.infer<typeof residenceRoomResponseSchema>;

export const residenceOccupancyResponseSchema = z.object({
  residence: residenceResponseSchema,
  rooms: z.array(residenceRoomResponseSchema),
});
export type ResidenceOccupancyResponseDto = z.infer<typeof residenceOccupancyResponseSchema>;

export const residencyResponseSchema = z.object({
  residencyId: z.string(),
  schoolId: z.string(),
  studentId: z.string(),
  residenceId: z.string(),
  roomId: z.string(),
  bed: z.string(),
  startDate: z.string(),
  endDate: z.string().optional(),
  status: z.enum(RESIDENCY_STATUSES),
  reason: z.string().optional(),
  endReason: z.string().optional(),
  /** Set on a stay that ended because the student moved. */
  movedToResidencyId: z.string().optional(),
  movedFromResidencyId: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ResidencyResponseDto = z.infer<typeof residencyResponseSchema>;
