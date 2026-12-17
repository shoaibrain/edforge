import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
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

export type GrantBusConsentBody = z.infer<typeof grantBusConsentSchema>;
export type StartTripBody = z.infer<typeof startTripSchema>;
export type TripLocationsBody = z.infer<typeof tripLocationsSchema>;

export class BusSchoolQueryDto extends createZodDto(busSchoolQuerySchema) {}
export class GrantBusConsentDto extends createZodDto(grantBusConsentSchema) {}
export class StartTripDto extends createZodDto(startTripSchema) {}
export class TripLocationsDto extends createZodDto(tripLocationsSchema) {}
