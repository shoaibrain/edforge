import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

/**
 * #2384 — health room bodies and answers. Mirrors
 * packages/shared-types/src/schemas/academics/health-room.schema.ts, which is
 * not published yet; keep the two in step.
 */
const uuid = z.string().uuid();
const isoDateTime = z.string().datetime({ offset: true });
const text = (max: number) => z.string().trim().min(1).max(max);

export const HEALTH_VISIT_REASONS = ['headache', 'stomach_ache', 'injury', 'fever', 'feeling_sick', 'other'] as const;
export const HEALTH_VISIT_ACTIONS = ['rested', 'water', 'ice_pack', 'cleaned_bandaged', 'took_temperature', 'medicine_from_home'] as const;
export const HEALTH_VISIT_NEXT = ['back_to_class', 'stays_to_rest', 'going_home'] as const;

export const HEALTH_PLACE_KINDS = ['bed', 'chair'] as const;
const placeSchema = z.object({ kind: z.enum(HEALTH_PLACE_KINDS), number: z.number().int().min(1).max(50) }).strict();

const written = {
  /** A bed or chair of the room; null takes the student out of one. */
  place: placeSchema.nullable().optional(),
  why: z.enum(HEALTH_VISIT_REASONS).optional(),
  whyNote: text(300).optional(),
  /** The reading in degrees Celsius; seen only by those who see the reason. */
  temperatureC: z.number().min(30).max(45).optional(),
  done: z.array(z.enum(HEALTH_VISIT_ACTIONS)).max(HEALTH_VISIT_ACTIONS.length).optional(),
  then: z.enum(HEALTH_VISIT_NEXT).optional(),
  expectedPickupAt: isoDateTime.optional(),
  /** The words the sheet showed; sending them tells the family, once per visit. */
  familyMessage: text(1000).optional(),
};

export const createHealthVisitSchema = z.object({
  schoolId: uuid,
  studentId: uuid,
  arrivedAt: isoDateTime.optional(),
  sentByStaffId: uuid.optional(),
  ...written,
  /** A retry with the same key, by the same caller at the same school, answers the first visit. */
  idempotencyKey: z.string().min(8).max(100).optional(),
}).strict();

export const updateHealthVisitSchema = z.object({
  schoolId: uuid,
  ...written,
  leftAt: isoDateTime.optional(),
  /** Drops a mistyped reading, named by its time. It is kept, and leaves the chart. */
  removeReadingAt: isoDateTime.optional(),
}).strict().refine((v) => Object.keys(v).length > 1, { message: 'Change at least one field' });

export const setHealthRoomSchema = z.object({
  schoolId: uuid,
  beds: z.number().int().min(0).max(50),
  chairs: z.number().int().min(0).max(20),
  /** The line under the title, such as where the room is. */
  location: text(80).optional(),
}).strict();
export const voidHealthVisitSchema = z.object({ schoolId: uuid, reason: text(300) }).strict();
export const acknowledgeHealthVisitSchema = z.object({ studentId: uuid }).strict();

/** `from` reads the visits of a span ending on `date` (nurse and admin; at most 31 days). */
const dayQuerySchema = z.object({ schoolId: uuid, date: z.string().date().optional(), from: z.string().date().optional() });
const schoolQuerySchema = z.object({ schoolId: uuid });
const presenceQuerySchema = z.object({ schoolId: uuid, sectionId: uuid });
const familyQuerySchema = z.object({ studentId: uuid });

export type CreateHealthVisitInput = z.infer<typeof createHealthVisitSchema>;
export type UpdateHealthVisitInput = z.infer<typeof updateHealthVisitSchema>;
export type SetHealthRoomInput = z.infer<typeof setHealthRoomSchema>;
export type VoidHealthVisitInput = z.infer<typeof voidHealthVisitSchema>;
export type HealthDayQuery = z.infer<typeof dayQuerySchema>;
export type HealthPresenceQuery = z.infer<typeof presenceQuerySchema>;

export class CreateHealthVisitDto extends createZodDto(createHealthVisitSchema) {}
export class UpdateHealthVisitDto extends createZodDto(z.object({ schoolId: uuid, ...written, leftAt: isoDateTime.optional(), removeReadingAt: isoDateTime.optional() })) {}
export class SetHealthRoomDto extends createZodDto(setHealthRoomSchema) {}
export class VoidHealthVisitDto extends createZodDto(voidHealthVisitSchema) {}
export class AcknowledgeHealthVisitDto extends createZodDto(acknowledgeHealthVisitSchema) {}
export class HealthDayQueryDto extends createZodDto(dayQuerySchema) {}
export class HealthSchoolQueryDto extends createZodDto(schoolQuerySchema) {}
export class HealthPresenceQueryDto extends createZodDto(presenceQuerySchema) {}
export class HealthFamilyQueryDto extends createZodDto(familyQuerySchema) {}

export type HealthVisitStatus = 'not_written' | 'resting' | 'waiting_pickup' | 'back_in_class' | 'gone_home';
export interface HealthActor { userId: string; staffId: string | null; name: string }

export interface HealthPlace { kind: (typeof HEALTH_PLACE_KINDS)[number]; number: number }
export interface HealthRoomSetup { beds: number; chairs: number; location: string | null }
export interface HealthReading { at: string; temperatureC: number }

/** Who is or was there: all a leader sees. */
export interface HealthVisitSummary {
  visitId: string;
  studentId: string;
  studentName: string;
  gradeLevel: string | null;
  arrivedAt: string;
  leftAt: string | null;
  status: HealthVisitStatus;
  /** Only when the student is in a bed or chair. */
  place?: HealthPlace;
}

/** The nurse's and the tenant admin's view. */
export interface HealthVisit extends HealthVisitSummary {
  why: (typeof HEALTH_VISIT_REASONS)[number] | null;
  whyNote: string | null;
  temperatureC: number | null;
  /** Every reading of the stay, oldest first. */
  readings: HealthReading[];
  done: Array<(typeof HEALTH_VISIT_ACTIONS)[number]>;
  then: (typeof HEALTH_VISIT_NEXT)[number] | null;
  expectedPickupAt: string | null;
  sentBy: { staffId: string; name: string } | null;
  recordedBy: HealthActor;
  family: { toldAt: string; message: string; acknowledgedAt: string | null } | null;
  voided: { at: string; by: HealthActor; reason: string } | null;
}

export type HealthDay =
  | { date: string; view: 'full'; room: HealthRoomSetup | null; open: HealthVisit[]; earlier: HealthVisit[]; totalToday: number }
  | { date: string; view: 'limited'; room: HealthRoomSetup | null; open: HealthVisitSummary[]; earlier: HealthVisitSummary[]; totalToday: number };

export interface HealthPresence { here: Array<{ studentId: string; since: string }>; back: Array<{ studentId: string; at: string }> }

export interface FamilyHealthVisit {
  visitId: string;
  studentId: string;
  arrivedAt: string;
  message: string;
  toldAt: string;
  acknowledgedAt: string | null;
}

const day = z.string().date();
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const orderFields = {
  medicine: text(100),
  dose: text(100),
  /** Times of day in the school's time zone; or `asNeeded`. */
  times: z.array(clock).min(1).max(6).optional(),
  asNeeded: z.boolean().optional(),
  from: day,
  to: day,
  instructions: text(300).optional(),
};
export const createMedicineOrderSchema = z.object({ schoolId: uuid, studentId: uuid, ...orderFields }).strict();
export const createFamilyMedicineOrderSchema = z.object({ studentId: uuid, ...orderFields }).strict();
export const endMedicineOrderSchema = z.object({ schoolId: uuid, studentId: uuid }).strict();
export const giveDoseSchema = z.object({ schoolId: uuid, studentId: uuid, dueTime: clock.optional(), note: text(300).optional() }).strict();
export const voidDoseSchema = z.object({ schoolId: uuid, studentId: uuid, reason: text(300) }).strict();

export type CreateMedicineOrderInput = z.infer<typeof createMedicineOrderSchema>;
export type CreateFamilyMedicineOrderInput = z.infer<typeof createFamilyMedicineOrderSchema>;
export type EndMedicineOrderInput = z.infer<typeof endMedicineOrderSchema>;
export type GiveDoseInput = z.infer<typeof giveDoseSchema>;
export type VoidDoseInput = z.infer<typeof voidDoseSchema>;

export class CreateMedicineOrderDto extends createZodDto(createMedicineOrderSchema) {}
export class CreateFamilyMedicineOrderDto extends createZodDto(createFamilyMedicineOrderSchema) {}
export class EndMedicineOrderDto extends createZodDto(endMedicineOrderSchema) {}
export class GiveDoseDto extends createZodDto(giveDoseSchema) {}
export class VoidDoseDto extends createZodDto(voidDoseSchema) {}

export interface MedicineOrder {
  orderId: string;
  studentId: string;
  medicine: string;
  dose: string;
  times: string[];
  asNeeded: boolean;
  from: string;
  to: string;
  instructions: string | null;
  writtenBy: 'family' | 'school';
  endedAt: string | null;
}

export interface GivenDose { doseId: string; dueTime: string | null; at: string; by: string }

export interface MedicineDue {
  date: string;
  items: Array<Pick<MedicineOrder, 'orderId' | 'studentId' | 'medicine' | 'dose' | 'instructions' | 'writtenBy'> & {
    studentName: string;
    gradeLevel: string | null;
    /** `null`: as needed. */
    dueTime: string | null;
    given: GivenDose[];
  }>;
}

export interface FamilyMedicine {
  items: Array<MedicineOrder & { given: Array<Pick<GivenDose, 'doseId' | 'at' | 'by'>> }>;
}
