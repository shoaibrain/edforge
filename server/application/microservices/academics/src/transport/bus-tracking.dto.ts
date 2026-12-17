import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { ATTENDANCE_SCAN_MAX } from '@aibrains/shared-types';
import { BUS_LOCATION_CONSENT_VERSION } from './bus-tracking-rules';

const uuid = z.string().uuid();

export const busSchoolQuerySchema = z.object({ schoolId: uuid });

/** The driver's own yes to the named consent text; nobody else can give it. */
export const grantBusConsentSchema = z.object({
  schoolId: uuid,
  consentVersion: z.literal(BUS_LOCATION_CONSENT_VERSION),
  accepted: z.literal(true),
}).strict();

export const startTripSchema = z.object({
  schoolId: uuid,
  direction: z.enum(['to_school', 'from_school']),
}).strict();

export const locationFixSchema = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  accuracyM: z.number().min(0).max(5000).optional(),
  headingDeg: z.number().min(0).max(360).optional(),
  speedKmh: z.number().min(0).max(200).optional(),
  recordedAt: z.string().datetime({ offset: true }),
}).strict();

/** Fixes the phone queued while offline; only the newest usable one is kept. */
export const tripLocationsSchema = z.object({
  schoolId: uuid,
  fixes: z.array(locationFixSchema).min(1).max(20),
}).strict();

/** One card scanned on the bus: `boarded` when the child gets on, `dropped` when they get off. */
export const boardingScanSchema = z.object({
  /** The student ID card's QR text (`edforge:student:<id>`), as at the gate. */
  code: z.string().trim().min(1).max(200),
  event: z.enum(['boarded', 'dropped']),
  at: z.string().datetime({ offset: true }),
  /** One per scan, sent again with every retry of the queued scan. */
  mutationId: uuid,
}).strict();

export const boardingScansSchema = z.object({
  schoolId: uuid,
  scans: z.array(boardingScanSchema).min(1).max(ATTENDANCE_SCAN_MAX),
}).strict();

export type GrantBusConsentBody = z.infer<typeof grantBusConsentSchema>;
export type StartTripBody = z.infer<typeof startTripSchema>;
export type TripLocationsBody = z.infer<typeof tripLocationsSchema>;
export type BoardingScansBody = z.infer<typeof boardingScansSchema>;

export class BusSchoolQueryDto extends createZodDto(busSchoolQuerySchema) {}
export class GrantBusConsentDto extends createZodDto(grantBusConsentSchema) {}
export class StartTripDto extends createZodDto(startTripSchema) {}
export class TripLocationsDto extends createZodDto(tripLocationsSchema) {}
export class BoardingScansDto extends createZodDto(boardingScansSchema) {}
