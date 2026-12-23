/**
 * #1935 — school transport: vehicles, routes with ordered stops, each
 * student's route and stops (`/academics/transport/*`, flag `acadTransport`),
 * and the live bus position shared by the driver's phone with the driver's
 * own consent (flag `acadBusTracking`, which also needs `acadTransport`).
 */
import { z } from 'zod';

const uuid = z.string().uuid();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM');

export const transportSchoolQuerySchema = z.object({ schoolId: uuid });

export const createVehicleSchema = z.object({
  schoolId: uuid,
  registrationNumber: z.string().min(2).max(30),
  label: z.string().trim().min(1).max(60),
  seats: z.number().int().min(1).max(120),
  driverStaffId: uuid.optional(),
  busColour: z.string().trim().min(1).max(30).optional(),
}).strict();
export const updateVehicleSchema = z.object({
  label: z.string().trim().min(1).max(60).optional(),
  seats: z.number().int().min(1).max(120).optional(),
  driverStaffId: uuid.nullable().optional(),
  busColour: z.string().trim().min(1).max(30).nullable().optional(),
  isActive: z.boolean().optional(),
  version: z.number().int().min(1),
}).strict();

export const routeStopSchema = z.object({
  stopId: z.string().regex(/^[a-z0-9-]{1,40}$/, 'lower-case letters, digits and dashes'),
  name: z.string().trim().min(1).max(80),
  pickupTime: clock.optional(),
  dropTime: clock.optional(),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
}).strict();
export type RouteStop = z.infer<typeof routeStopSchema>;

export const createRouteSchema = z.object({
  schoolId: uuid,
  name: z.string().trim().min(1).max(80),
  stops: z.array(routeStopSchema).min(1).max(60),
  vehicleId: uuid.optional(),
  driverStaffId: uuid.optional(),
  /** The finance fee structure (type `transport`) that charges riders of this route. */
  feeStructureId: uuid.optional(),
}).strict();
export const updateRouteSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  stops: z.array(routeStopSchema).min(1).max(60).optional(),
  vehicleId: uuid.nullable().optional(),
  driverStaffId: uuid.nullable().optional(),
  feeStructureId: uuid.nullable().optional(),
  isActive: z.boolean().optional(),
  version: z.number().int().min(1),
}).strict();

export const assignTransportSchema = z.object({
  schoolId: uuid,
  routeId: uuid,
  pickupStopId: z.string().min(1).max(40),
  /** Defaults to the pickup stop. */
  dropStopId: z.string().min(1).max(40).optional(),
  /** Defaults to the school's today. */
  startsOn: isoDate.optional(),
}).strict();

export type CreateVehicleDto = z.infer<typeof createVehicleSchema>;
export type UpdateVehicleDto = z.infer<typeof updateVehicleSchema>;
export type CreateRouteDto = z.infer<typeof createRouteSchema>;
export type UpdateRouteDto = z.infer<typeof updateRouteSchema>;
export type AssignTransportDto = z.infer<typeof assignTransportSchema>;

const stamp = {
  createdAt: z.string(),
  createdBy: z.string(),
  updatedAt: z.string(),
  updatedBy: z.string(),
  /** Send it back as `version` on the next update. */
  version: z.number().int(),
};

export const transportVehicleResponseSchema = z.object({
  schoolId: z.string(),
  vehicleId: z.string(),
  registrationNumber: z.string(),
  label: z.string(),
  seats: z.number().int(),
  driverStaffId: z.string().optional(),
  busColour: z.string().optional(),
  isActive: z.boolean(),
  ...stamp,
});
export type TransportVehicleResponseDto = z.infer<typeof transportVehicleResponseSchema>;

export const transportRouteResponseSchema = z.object({
  schoolId: z.string(),
  routeId: z.string(),
  name: z.string(),
  stops: z.array(routeStopSchema),
  vehicleId: z.string().optional(),
  driverStaffId: z.string().optional(),
  feeStructureId: z.string().optional(),
  riderCount: z.number().int(),
  isActive: z.boolean(),
  ...stamp,
});
export type TransportRouteResponseDto = z.infer<typeof transportRouteResponseSchema>;

export const transportAssignmentResponseSchema = z.object({
  schoolId: z.string(),
  studentId: z.string(),
  routeId: z.string(),
  pickupStopId: z.string(),
  dropStopId: z.string(),
  startsOn: z.string(),
  ...stamp,
});
export type TransportAssignmentResponseDto = z.infer<typeof transportAssignmentResponseSchema>;

export const transportRiderSchema = z.object({
  studentId: z.string(),
  routeId: z.string(),
  pickupStopId: z.string(),
  dropStopId: z.string(),
  startsOn: z.string(),
});
export type TransportRiderDto = z.infer<typeof transportRiderSchema>;

export const transportVehicleListResponseSchema = z.object({ items: z.array(transportVehicleResponseSchema) });
export const transportRouteListResponseSchema = z.object({ items: z.array(transportRouteResponseSchema) });
export const transportRidersResponseSchema = z.object({ route: transportRouteResponseSchema, items: z.array(transportRiderSchema) });

// ---- Live bus (C4.8) ----

/** The consent text a driver accepts; a new text gets a new version. */
export const BUS_LOCATION_CONSENT_VERSION = 'bus-location-v1';
export const BUS_TRIP_DIRECTIONS = ['to_school', 'from_school'] as const;
export type BusTripDirection = (typeof BUS_TRIP_DIRECTIONS)[number];

export const busSchoolQuerySchema = z.object({ schoolId: uuid });

/** The driver's own yes to the named consent text; nobody else can give it. */
export const grantBusConsentSchema = z.object({
  schoolId: uuid,
  consentVersion: z.literal(BUS_LOCATION_CONSENT_VERSION),
  accepted: z.literal(true),
}).strict();

export const startTripSchema = z.object({
  schoolId: uuid,
  direction: z.enum(BUS_TRIP_DIRECTIONS),
}).strict();

export const locationFixSchema = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  accuracyM: z.number().min(0).max(5000).optional(),
  headingDeg: z.number().min(0).max(360).optional(),
  speedKmh: z.number().min(0).max(200).optional(),
  recordedAt: z.string().datetime({ offset: true }),
}).strict();
export type LocationFix = z.infer<typeof locationFixSchema>;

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

export const BOARDING_SCAN_MAX = 50;

export const boardingScansSchema = z.object({
  schoolId: uuid,
  scans: z.array(boardingScanSchema).min(1).max(BOARDING_SCAN_MAX),
}).strict();

// ---- Trip events, stand-in bus and help phone (#2435, flag `acadTransportTripEvents`) ----

export const TRIP_DELAY_MAX_MINUTES = 180;

/** Sent by the trip's driver; the same `mutationId` again is a replay, not a second event. */
export const tripEventSchema = z.discriminatedUnion('kind', [
  z.object({
    schoolId: uuid,
    mutationId: uuid,
    at: z.string().datetime({ offset: true }),
    kind: z.literal('delay'),
    minutes: z.number().int().min(1).max(TRIP_DELAY_MAX_MINUTES),
    reason: z.string().trim().min(1).max(120).optional(),
  }).strict(),
  z.object({
    schoolId: uuid,
    mutationId: uuid,
    at: z.string().datetime({ offset: true }),
    kind: z.literal('help'),
  }).strict(),
]);

/** A replacement vehicle for one route on one school day and direction. */
export const standInSchema = z.object({
  schoolId: uuid,
  date: isoDate,
  direction: z.enum(BUS_TRIP_DIRECTIONS),
  vehicleId: uuid,
  driverStaffId: uuid.optional(),
}).strict();
export const clearStandInSchema = z.object({
  schoolId: uuid,
  date: isoDate,
  direction: z.enum(BUS_TRIP_DIRECTIONS),
}).strict();

/** The number a driver calls for help; without one, the school's own phone is used. */
export const transportSettingsSchema = z.object({
  schoolId: uuid,
  transportPhone: z.string().trim().min(3).max(30).regex(/^[0-9+()\-\s]+$/, 'digits, spaces, + ( ) -').nullable(),
}).strict();

export type TripEventDto = z.infer<typeof tripEventSchema>;
export type StandInDto = z.infer<typeof standInSchema>;
export type ClearStandInDto = z.infer<typeof clearStandInSchema>;
export type TransportSettingsDto = z.infer<typeof transportSettingsSchema>;

export const standInResponseSchema = z.object({
  schoolId: z.string(),
  routeId: z.string(),
  date: z.string(),
  direction: z.enum(BUS_TRIP_DIRECTIONS),
  vehicleId: z.string(),
  driverStaffId: z.string().optional(),
  updatedAt: z.string(),
  updatedBy: z.string(),
});
export const transportSettingsResponseSchema = z.object({
  schoolId: z.string(),
  transportPhone: z.string().optional(),
  updatedAt: z.string(),
  updatedBy: z.string(),
});

export type GrantBusConsentDto = z.infer<typeof grantBusConsentSchema>;
export type StartTripDto = z.infer<typeof startTripSchema>;
export type TripLocationsDto = z.infer<typeof tripLocationsSchema>;
export type BoardingScansDto = z.infer<typeof boardingScansSchema>;

export const busConsentSchema = z.object({
  schoolId: z.string(),
  staffId: z.string(),
  consentVersion: z.string(),
  status: z.enum(['granted', 'withdrawn']),
  grantedAt: z.string().optional(),
  withdrawnAt: z.string().optional(),
  updatedAt: z.string(),
});
export type BusConsentDto = z.infer<typeof busConsentSchema>;

/** `GET /academics/transport/location-consent`: the text version to show and the driver's own answer, if any. */
export const busConsentStateResponseSchema = z.object({
  consentVersion: z.string(),
  consent: busConsentSchema.nullable(),
});

export const tripViewSchema = z.object({
  routeId: z.string(),
  tripId: z.string(),
  direction: z.enum(BUS_TRIP_DIRECTIONS),
  startedAt: z.string(),
  vehicleId: z.string().optional(),
  position: z.object({
    latitude: z.number(),
    longitude: z.number(),
    accuracyM: z.number().optional(),
    headingDeg: z.number().optional(),
    speedKmh: z.number().optional(),
    recordedAt: z.string(),
  }).optional(),
  /** No usable fix in the last two minutes. */
  stale: z.boolean(),
  /** The driver's latest delay report on this trip. */
  delay: z.object({ minutes: z.number().int(), reason: z.string().optional(), at: z.string() }).optional(),
  /** The driver asked the school for help on this trip. */
  help: z.object({ at: z.string() }).optional(),
  /** The replacement vehicle this trip runs with, or null when it runs with the route's own. */
  standIn: z.object({ vehicleId: z.string(), label: z.string(), registrationNumber: z.string() }).nullable().optional(),
  /** Only on the driver's own trip answers: the number to call for help. */
  helpPhone: z.string().optional(),
});
export type TripViewDto = z.infer<typeof tripViewSchema>;

export const busLiveResponseSchema = z.object({ items: z.array(tripViewSchema) });
export const tripLocationsResponseSchema = z.object({ kept: z.boolean() });
/** `recorded` wrote it; `kept` means a later delay was already held; `replayed` means this mutationId was already recorded. */
export const tripEventResponseSchema = z.object({ result: z.enum(['recorded', 'kept', 'replayed']), trip: tripViewSchema });


/**
 * `GET /academics/transport/students/{studentId}/bus`, or null when the
 * student has no route. `trip` is null when no trip is running, and for
 * callers who may see the route but not the live position (class teachers).
 */
export const studentBusViewSchema = z.object({
  studentId: z.string(),
  routeId: z.string(),
  routeName: z.string(),
  pickupStopId: z.string(),
  dropStopId: z.string(),
  stops: z.array(routeStopSchema),
  trip: tripViewSchema.nullable(),
  /** On the running trip: when the child got on and off, from the driver's card scans. */
  ride: z.object({ boardedAt: z.string().optional(), droppedAt: z.string().optional() }).nullable(),
  /** Who is on the running trip's bus: first names and the plate only. Null for restricted guardians and with no trip. */
  crew: z.object({
    driverFirstName: z.string().optional(),
    aideFirstName: z.string().optional(),
    plate: z.string().optional(),
    busColour: z.string().optional(),
  }).nullable().optional(),
});
export type StudentBusViewDto = z.infer<typeof studentBusViewSchema>;
