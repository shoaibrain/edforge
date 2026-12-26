/**
 * #1935 — school transport: vehicles, routes with ordered stops, each
 * student's route and stops (`/academics/transport/*`, flag `acadTransport`),
 * and the live bus position shared by the driver's phone with the driver's
 * own consent (flag `acadBusTracking`, which also needs `acadTransport`).
 */
import { z } from 'zod';
import { VEHICLE_DOCUMENT_TYPES } from './document-catalog.schema';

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
  /** The adult who rides the bus with the students (flag `acadBusAides`). */
  aideStaffId: uuid.optional(),
}).strict();
export const updateVehicleSchema = z.object({
  label: z.string().trim().min(1).max(60).optional(),
  seats: z.number().int().min(1).max(120).optional(),
  driverStaffId: uuid.nullable().optional(),
  busColour: z.string().trim().min(1).max(30).nullable().optional(),
  aideStaffId: uuid.nullable().optional(),
  isActive: z.boolean().optional(),
  version: z.number().int().min(1),
}).strict();

export const routeStopSchema = z.object({
  stopId: z.string().regex(/^[a-z0-9-]{1,40}$/, 'lower-case letters, digits and dashes'),
  name: z.string().trim().min(1).max(80),
  /** What a stand-in driver looks for at this stop ("by the cell tower"). */
  landmark: z.string().trim().min(1).max(120).optional(),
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
  /** Overrides the vehicle's aide for this route (flag `acadBusAides`). */
  aideStaffId: uuid.optional(),
  /** The finance fee structure (type `transport`) that charges riders of this route. */
  feeStructureId: uuid.optional(),
}).strict();
export const updateRouteSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  stops: z.array(routeStopSchema).min(1).max(60).optional(),
  vehicleId: uuid.nullable().optional(),
  driverStaffId: uuid.nullable().optional(),
  aideStaffId: uuid.nullable().optional(),
  feeStructureId: uuid.nullable().optional(),
  isActive: z.boolean().optional(),
  version: z.number().int().min(1),
}).strict();

export const BUS_TRIP_DIRECTIONS = ['to_school', 'from_school'] as const;
export type BusTripDirection = (typeof BUS_TRIP_DIRECTIONS)[number];

const riderDirectionsSchema = z.array(z.enum(BUS_TRIP_DIRECTIONS)).min(1).max(2)
  .refine((d) => new Set(d).size === d.length, { message: 'Each direction once' });
const riderDaysSchema = z.array(z.number().int().min(0).max(6)).min(1).max(7)
  .refine((d) => new Set(d).size === d.length, { message: 'Each day once' });

export const assignTransportSchema = z.object({
  schoolId: uuid,
  routeId: uuid,
  pickupStopId: z.string().min(1).max(40),
  /** Defaults to the pickup stop. */
  dropStopId: z.string().min(1).max(40).optional(),
  /** Defaults to the school's today. */
  startsOn: isoDate.optional(),
  /** #2437 (acadTransportRiderDays): the trip directions the student rides; absent means both. */
  directions: riderDirectionsSchema.optional(),
  /** #2437: weekdays the student rides, 0 Sunday to 6 Saturday (as day routines count them); absent means every day. */
  days: riderDaysSchema.optional(),
  /** The family allows the child to leave the stop alone; recorded by the office. Absent keeps what is stored. */
  mayWalkHome: z.boolean().optional(),
}).strict();

/** #2437: the riders of one direction of the route, on one date's weekday. Both need acadTransportRiderDays. */
export const transportRidersQuerySchema = z.object({
  schoolId: uuid,
  direction: z.enum(BUS_TRIP_DIRECTIONS).optional(),
  date: isoDate.optional(),
});
export type TransportRidersQueryDto = z.infer<typeof transportRidersQuerySchema>;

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
  aideStaffId: z.string().optional(),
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
  aideStaffId: z.string().optional(),
  feeStructureId: z.string().optional(),
  riderCount: z.number().int(),
  /** #2437 (only while acadTransportRiderDays is on): everyone assigned who rides each direction, on any day. */
  ridersByDirection: z.object({ to_school: z.number().int(), from_school: z.number().int() }).optional(),
  /**
   * #2437: riders of each direction on each weekday (index 0 Sunday to 6 Saturday), counting everyone
   * assigned; free seats on a date are the vehicle's seats less that weekday's count.
   */
  ridersByDay: z.object({ to_school: z.array(z.number().int()).length(7), from_school: z.array(z.number().int()).length(7) }).optional(),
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
  /** #2437: absent means both directions. */
  directions: z.array(z.enum(BUS_TRIP_DIRECTIONS)).optional(),
  /** #2437: 0 Sunday to 6 Saturday; absent means every day. */
  days: z.array(z.number().int()).optional(),
  ...stamp,
  mayWalkHome: z.boolean().optional(),
});
export type TransportAssignmentResponseDto = z.infer<typeof transportAssignmentResponseSchema>;

export const transportRiderSchema = z.object({
  studentId: z.string(),
  routeId: z.string(),
  pickupStopId: z.string(),
  dropStopId: z.string(),
  startsOn: z.string(),
  /** #2437: absent means both directions. */
  directions: z.array(z.enum(BUS_TRIP_DIRECTIONS)).optional(),
  /** #2437: 0 Sunday to 6 Saturday; absent means every day. */
  days: z.array(z.number().int()).optional(),
  /** #2432, with `acadTransportPlanChanges` on: the trips today the family said the child is not riding. */
  notRiding: z.array(z.lazy(() => notRidingEntrySchema)).optional(),
  otherCollector: z.array(z.lazy(() => otherCollectorEntrySchema)).optional(),
  mayWalkHome: z.boolean().optional(),
});
export type TransportRiderDto = z.infer<typeof transportRiderSchema>;

export const transportVehicleListResponseSchema = z.object({ items: z.array(transportVehicleResponseSchema) });
export const transportRouteListResponseSchema = z.object({ items: z.array(transportRouteResponseSchema) });
export const transportRidersResponseSchema = z.object({ route: transportRouteResponseSchema, items: z.array(transportRiderSchema) });

// ---- Live bus (C4.8) ----

/** The consent text a driver accepts; a new text gets a new version. */
export const BUS_LOCATION_CONSENT_VERSION = 'bus-location-v1';

// ---- Plan changes from families (#2432, flag `acadTransportPlanChanges`) ----

export const PLAN_CHANGE_MAX_DATES = 14;
/** How far ahead a family may say a child is not riding, in days from the school's today. */
export const PLAN_CHANGE_MAX_DAYS_AHEAD = 30;

/**
 * `POST /academics/transport/students/{studentId}/plan-changes`: the child is
 * not riding on these trips. Directions use the trip words (`to_school` is the
 * morning trip, `from_school` the afternoon one). `otherCollector` says someone
 * else collects the child: afternoon only, naming a collector (#2431) who may
 * collect on every date. It does not say the child is not riding.
 */
export const createPlanChangeSchema = z.object({
  schoolId: uuid,
  /** One per change, sent again with every retry: a repeat returns the same change. */
  mutationId: uuid,
  kind: z.enum(['notRiding', 'otherCollector']),
  /** With `otherCollector` only. */
  collectorId: uuid.optional(),
  directions: z.array(z.enum(BUS_TRIP_DIRECTIONS)).min(1).max(2)
    .refine((d) => new Set(d).size === d.length, 'Each direction once'),
  dates: z.array(isoDate).min(1).max(PLAN_CHANGE_MAX_DATES)
    .refine((d) => new Set(d).size === d.length, 'Each date once'),
}).strict().superRefine((c, ctx) => {
  if (c.kind === 'otherCollector' ? !c.collectorId : !!c.collectorId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['collectorId'], message: 'A collector goes with otherCollector, and only with it' });
  }
  if (c.kind === 'otherCollector' && c.directions.some((d) => d !== 'from_school')) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['directions'], message: 'Someone else collects after school only' });
  }
});
export type CreatePlanChangeDto = z.infer<typeof createPlanChangeSchema>;

/** Who said it, as the crew and the family see it ("Mother said not riding"); never contact details. */
export const planChangeAuthorSchema = z.object({
  name: z.string(),
  /** The guardian's relationship to the child (`mother`), or the staff member's role. */
  relation: z.string(),
});

export const planChangeResponseSchema = z.object({
  changeId: z.string(),
  studentId: z.string(),
  routeId: z.string(),
  kind: z.enum(['notRiding', 'otherCollector']),
  collectorId: z.string().optional(),
  directions: z.array(z.enum(BUS_TRIP_DIRECTIONS)),
  dates: z.array(z.string()),
  by: planChangeAuthorSchema,
  createdAt: z.string(),
});
export type PlanChangeResponseDto = z.infer<typeof planChangeResponseSchema>;

/** One trip the child is not riding. */
export const notRidingEntrySchema = z.object({
  changeId: z.string(),
  direction: z.enum(BUS_TRIP_DIRECTIONS),
  date: z.string(),
  by: planChangeAuthorSchema,
});
export type NotRidingEntryDto = z.infer<typeof notRidingEntrySchema>;

/** Someone else collects the child that day; named only while they may still collect. */
export const otherCollectorEntrySchema = z.object({
  changeId: z.string(),
  date: z.string(),
  collectorId: z.string(),
  name: z.string(),
  relationship: z.string(),
  by: planChangeAuthorSchema,
});
export type OtherCollectorEntryDto = z.infer<typeof otherCollectorEntrySchema>;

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

/** How long the bus waits at a stop before a child can be recorded as not there. */
export const TRANSPORT_STOP_WAIT_SECONDS = 120;

/**
 * One rider getting on (`boarded`) or off (`dropped`): a card scanned, or a
 * tap on the child's face (`studentId`, flag `acadBusAides`). Exactly one of the two.
 */
export const boardingScanSchema = z.object({
  /** The student ID card's QR text (`edforge:student:<id>`), as at the gate. */
  code: z.string().trim().min(1).max(200).optional(),
  studentId: uuid.optional(),
  /** `notAtStop` and `staysOnBus` are handovers (flag `acadTransportHandovers`); neither means the child is missing. */
  event: z.enum(['boarded', 'dropped', 'notAtStop', 'staysOnBus', 'undo']),
  /** With `undo`: which tap to take back. */
  undoes: z.enum(['boarded', 'dropped', 'notAtStop', 'staysOnBus']).optional(),
  at: z.string().datetime({ offset: true }),
  /** With `dropped`: the collector the child was handed to (flag `acadTransportHandovers`, with `acadCollectors`). */
  handedToCollectorId: z.string().min(1).max(60).optional(),
  /** With `dropped` when no collector takes the child: walked home alone (the family allows it), or back to school after `staysOnBus`. */
  handedTo: z.enum(['alone', 'school']).optional(),
  /** With `notAtStop`: how long the bus waited; at least TRANSPORT_STOP_WAIT_SECONDS. */
  waitedSeconds: z.number().int().min(0).max(3600).optional(),
  /** One per scan, sent again with every retry of the queued scan. */
  mutationId: uuid,
}).strict()
  .refine((s) => (s.code === undefined) !== (s.studentId === undefined), { message: 'Send the card code or the studentId, not both' })
  .refine((s) => (s.handedToCollectorId === undefined && s.handedTo === undefined) || s.event === 'dropped', { message: 'A hand-over goes with a drop' })
  .refine((s) => s.handedToCollectorId === undefined || s.handedTo === undefined, { message: 'Send a collector or handedTo, not both' })
  .refine((s) => (s.undoes !== undefined) === (s.event === 'undo'), { message: 'undoes goes with undo' })
  .refine((s) => s.event !== 'notAtStop' || (s.waitedSeconds ?? 0) >= TRANSPORT_STOP_WAIT_SECONDS, { message: `Wait ${TRANSPORT_STOP_WAIT_SECONDS} seconds before recording notAtStop` });

export const BOARDING_SCAN_MAX = 50;

export const boardingScansSchema = z.object({
  schoolId: uuid,
  scans: z.array(boardingScanSchema).min(1).max(BOARDING_SCAN_MAX),
}).strict();

/** The crew's end-of-trip walk to the back (flag `acadTransportHandovers`): no one is on board. */
export const emptyCheckSchema = z.object({ schoolId: uuid, checkedAt: z.string().datetime({ offset: true }), mutationId: uuid }).strict();
export type EmptyCheckDto = z.infer<typeof emptyCheckSchema>;

/**
 * #2436 — the driver's phone says when the bus reached or left a stop
 * (acadTransportStopTimes). Only the stop and the time are kept, never a
 * position. The earliest `reached` and the latest `left` of a stop win, so a
 * resent queue changes nothing.
 */
export const tripStopEventSchema = z.object({
  stopId: routeStopSchema.shape.stopId,
  kind: z.enum(['reached', 'left']),
  at: z.string().datetime({ offset: true }),
  /** One per event, sent again with every retry of the queued event. */
  mutationId: uuid,
}).strict();

export const TRIP_STOP_EVENT_MAX = 60;

export const tripStopEventsSchema = z.object({
  schoolId: uuid,
  events: z.array(tripStopEventSchema).min(1).max(TRIP_STOP_EVENT_MAX),
}).strict();
export type TripStopEventsDto = z.infer<typeof tripStopEventsSchema>;

export const tripStopEventResultSchema = z.object({
  mutationId: z.string(),
  stopId: z.string(),
  /** `kept`: an earlier reach (or a later leave) of the stop was already held. */
  result: z.enum(['recorded', 'kept', 'refused']),
  code: z.string().optional(),
});
export const tripStopEventsResponseSchema = z.object({ results: z.array(tripStopEventResultSchema) });
export type TripStopEventsResponseDto = z.infer<typeof tripStopEventsResponseSchema>;

export const stopTimesQuerySchema = z.object({
  schoolId: uuid,
  direction: z.enum(BUS_TRIP_DIRECTIONS),
}).strict();
export type StopTimesQueryDto = z.infer<typeof stopTimesQuerySchema>;

/**
 * `GET /academics/transport/routes/{routeId}/stop-times`: per stop, the median
 * minutes from the trip's start to the bus reaching it (or leaving it, when
 * only that was sent), over the route's last 20 trips in that direction, not
 * counting the one running. `spreadMinutes` is how much the stop varies: the
 * interquartile range (75th minus 25th percentile) of those minutes, rounded
 * to whole minutes. `trips` is how many of those trips reached the stop.
 */
export const stopTimesResponseSchema = z.object({
  items: z.array(z.object({
    stopId: z.string(),
    medianMinutesFromStart: z.number(),
    spreadMinutes: z.number().int(),
    trips: z.number().int(),
  })),
});
export type StopTimesResponseDto = z.infer<typeof stopTimesResponseSchema>;

/**
 * `GET /academics/transport/routes/{routeId}/trips/{tripId}/unaccounted`: the
 * riders who got on and were never marked off, while the ride rows last. A
 * trip the server closed (endedBy 'server') is never an empty-bus check, so
 * its riders stay here. `running` is whether the trip is still on the road.
 */
export const unaccountedRidersResponseSchema = z.object({
  tripId: z.string(),
  running: z.boolean(),
  items: z.array(z.object({ studentId: z.string(), boardedAt: z.string() })),
});
export type UnaccountedRidersResponseDto = z.infer<typeof unaccountedRidersResponseSchema>;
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
export const VEHICLE_PAPER_GATE_KINDS = ['vehicle_registration', 'vehicle_inspection', 'vehicle_insurance', 'vehicle_permit'] as const;
/** The office lets a bus run although the paper on file has lapsed, for one renewed but not yet uploaded. */
export const paperOverrideSchema = z.object({
  schoolId: uuid,
  kind: z.enum(VEHICLE_PAPER_GATE_KINDS),
  until: isoDate,
  reason: z.string().trim().min(3).max(300),
  /** Lets one trip go: this route and direction, today only (`until` is today). Without it the bus runs until `until`. */
  trip: z.object({ routeId: uuid, direction: z.enum(BUS_TRIP_DIRECTIONS) }).strict().optional(),
}).strict();
export type PaperOverrideDto = z.infer<typeof paperOverrideSchema>;

export const MISSING_LADDER_STEPS = ['crew', 'office', 'principal', 'family'] as const;
export const MISSING_OUTCOMES = ['found', 'collected_by_family', 'raised_in_error'] as const;
/** #2434 — a child who was on the trip and has not been accounted for since. */
export const raiseMissingSchema = z.object({ schoolId: uuid, studentId: uuid, tripId: uuid, note: z.string().trim().min(1).max(300).optional() }).strict();
export const closeMissingSchema = z.object({ schoolId: uuid, outcome: z.enum(MISSING_OUTCOMES), note: z.string().trim().min(1).max(300).optional() }).strict();
export const missingListQuerySchema = z.object({ schoolId: uuid, status: z.enum(['open', 'closed']).default('open') }).strict();
export const missingCaseSchema = z.object({
  caseId: uuid,
  schoolId: uuid,
  studentId: uuid,
  tripId: uuid,
  routeId: uuid,
  status: z.enum(['open', 'closed']),
  raisedAt: z.string(),
  note: z.string().optional(),
  steps: z.array(z.object({ who: z.enum(MISSING_LADDER_STEPS), dueAt: z.string(), notifiedAt: z.string().optional() })),
  outcome: z.enum(MISSING_OUTCOMES).optional(),
  closeNote: z.string().optional(),
  closedAt: z.string().optional(),
});
export const missingListResponseSchema = z.object({ items: z.array(missingCaseSchema) });
export type RaiseMissingDto = z.infer<typeof raiseMissingSchema>;
export type CloseMissingDto = z.infer<typeof closeMissingSchema>;
export type MissingCaseResponseDto = z.infer<typeof missingCaseSchema>;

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

/** The stored settings, for the settings page. `transportPhone` null means the school's own phone is used. */
export interface TransportSettingsView {
  schoolId: string;
  transportPhone: string | null;
  updatedAt?: string;
}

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

/** One answer per scan sent, in order; `mutationId` makes a resent queue safe. */
export const boardingScanResultSchema = z.object({
  mutationId: z.string(),
  studentId: z.string().optional(),
  /** `recorded` wrote the time; `kept` means an earlier boarding (or a later drop) was already there. */
  result: z.enum(['recorded', 'kept', 'refused']),
  code: z.string().optional(),
});
export type BoardingScanResultDto = z.infer<typeof boardingScanResultSchema>;
export const boardingScansResponseSchema = z.object({ results: z.array(boardingScanResultSchema) });
export type BoardingScansResponseDto = z.infer<typeof boardingScansResponseSchema>;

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
  /** #2436, with acadTransportStopTimes on: when the bus reached and left each stop it has passed on this trip. */
  /**
   * Every stop of the route, in the order this trip passes them (as drawn on
   * a to_school trip, reversed on from_school). expectedAt is the trip's start
   * plus the stop's learned median, or null until three trips are learned.
   */
  stops: z.array(z.object({
    stopId: z.string(), reachedAt: z.string().optional(), leftAt: z.string().optional(), expectedAt: z.string().nullable(),
  })).optional(),
  /** #2436: the first stop after the furthest one passed; null once every stop is passed. */
  nextStopId: z.string().nullable().optional(),
  /**
   * #2436: minutes the bus is off its usual pace at the last stop it
   * reached: the minutes since the trip started, less that stop's learned
   * median. Positive when late, negative when early. On a morning trip, once
   * the bus reaches school, this is how late it arrived. Absent until the
   * route has three learned trips. Measured from the trip's start, so a late
   * start is not counted.
   */
  lateMinutes: z.number().int().optional(),
  /** #2436: metres in a straight line from the latest fix to the next stop, worked out on read and never stored. Absent without both points. */
  distanceToNextM: z.number().int().nonnegative().optional(),
  /** The driver's latest delay report on this trip. */
  delay: z.object({ minutes: z.number().int(), reason: z.string().optional(), at: z.string() }).optional(),
  /** The driver asked the school for help on this trip. */
  help: z.object({ at: z.string() }).optional(),
  /** The replacement vehicle this trip runs with, or null when it runs with the route's own. */
  standIn: z.object({ vehicleId: z.string(), label: z.string(), registrationNumber: z.string() }).nullable().optional(),
  /** Only on the driver's own trip answers: the number to call for help. */
  helpPhone: z.string().optional(),
  /** When the crew last confirmed no one was left on board (flag `acadTransportHandovers`). */
  emptyCheckedAt: z.string().optional(),
});
export type TripViewDto = z.infer<typeof tripViewSchema>;

export const busLiveResponseSchema = z.object({ items: z.array(tripViewSchema) });
export const tripLocationsResponseSchema = z.object({ kept: z.boolean() });
/** `recorded` wrote it; `kept` means a later delay was already held; `replayed` means this mutationId was already recorded. */
export const tripEventResponseSchema = z.object({ result: z.enum(['recorded', 'kept', 'replayed']), trip: tripViewSchema });


export const BUS_HANDOVER_TO = ['collector', 'alone', 'school'] as const;
const handoverSchema = z.object({ to: z.enum(BUS_HANDOVER_TO), name: z.string().optional(), stopName: z.string().optional() });
const rideTimesShape = {
  boardedAt: z.string().optional(),
  droppedAt: z.string().optional(),
  notAtStopAt: z.string().optional(),
  staysOnBusAt: z.string().optional(),
  /** How the drop ended; `name` only for the family, leaders, the transport office and the crew. */
  handover: handoverSchema.optional(),
};

/** `GET /academics/transport/trip-checks` — each trip of a day and whether the bus was checked empty. */
export const tripChecksQuerySchema = z.object({ schoolId: uuid, date: isoDate.optional() });
export const tripChecksResponseSchema = z.object({
  date: z.string(),
  items: z.array(z.object({
    tripId: z.string(),
    routeId: z.string(),
    direction: z.string(),
    startedAt: z.string(),
    endedAt: z.string().optional(),
    endedBy: z.string().optional(),
    /** `missed`: the trip is over and no one confirmed the bus was empty. */
    status: z.enum(['checked', 'open', 'missed']),
    checkedAt: z.string().optional(),
    checkedBy: z.object({ role: z.string(), name: z.string().optional() }).optional(),
    /** The office recorded the check after the trip was over, at this time. */
    recordedLateAt: z.string().optional(),
    leftOnBoard: z.array(z.string()),
  })),
});
export type TripChecksResponseDto = z.infer<typeof tripChecksResponseSchema>;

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
  ride: z.object(rideTimesShape).nullable(),
  /** The school day's trips on this route, running or over (flag `acadTransportHandovers`). */
  today: z.array(z.object({ tripId: z.string(), direction: z.string(), endedAt: z.string().optional(), ...rideTimesShape })).optional(),
  /** Who is on the running trip's bus: first names and the plate only. Null for restricted guardians and with no trip. */
  crew: z.object({
    driverFirstName: z.string().optional(),
    aideFirstName: z.string().optional(),
    plate: z.string().optional(),
    busColour: z.string().optional(),
    /** The bus's own name ("Bus 2"); the stand-in bus's on a stand-in trip. */
    busLabel: z.string().optional(),
  }).nullable().optional(),
  /** The route's usual bus, also with no trip running; null when the route has none. On a stand-in trip, `crew` names the bus that is running. */
  bus: z.object({ label: z.string(), busColour: z.string().optional(), plate: z.string().optional() }).nullable().optional(),
  /** #2432, with `acadTransportPlanChanges` on: the family's not-riding notices for today and later. */
  notRiding: z.array(notRidingEntrySchema).optional(),
  otherCollector: z.array(otherCollectorEntrySchema).optional(),
});
export type StudentBusViewDto = z.infer<typeof studentBusViewSchema>;

/**
 * `GET /academics/transport/my-trips`: the routes the caller drives or rides
 * as aide (flag `acadBusAides`), with what boarding needs and nothing more.
 */
export const myTripSchema = z.object({
  routeId: z.string(),
  routeName: z.string(),
  vehicle: z.object({ vehicleId: z.string(), label: z.string(), busColour: z.string().optional(), plate: z.string().optional() }).nullable(),
  crewRole: z.enum(['driver', 'aide']),
  /** First names only; absent when the school's staff names cannot be read. */
  driverFirstName: z.string().optional(),
  aideFirstName: z.string().optional(),
  stops: z.array(routeStopSchema),
  riders: z.array(z.object({
    studentId: z.string(),
    /** The full name for the driver; the first name only for a bus aide. */
    name: z.string(),
    /** The student's current grade level, from the student record. */
    gradeLevel: z.string().optional(),
    /** The student's section letter in that grade ("B"), when their classrooms agree on one. */
    sectionLetter: z.string().optional(),
    /** The current photo's version, for `GET /academics/students/{id}/photo?v=`; absent when no photo is on file. */
    photoVersion: z.string().optional(),
    pickupStopId: z.string(),
    dropStopId: z.string(),
    /** #2432, with `acadTransportPlanChanges` on: today's trips the family says the child is not riding, and who else collects them. */
    notRiding: z.array(notRidingEntrySchema).optional(),
    otherCollector: z.array(otherCollectorEntrySchema).optional(),
    /** Flag `acadTransportHandovers`: who may take this child today, who must not, and whether they may walk home. */
    collectors: z.array(z.object({ collectorId: z.string(), name: z.string(), relationship: z.string().optional() })).optional(),
    neverHandTo: z.array(z.object({ name: z.string() })).optional(),
    mayWalkHome: z.boolean().optional(),
  })),
  trip: tripViewSchema.nullable(),
  /** The school's rules the crew must follow (flag `acadTransportRules`). Only rules that are set appear. */
  rules: z.object({
    busAideRequired: z.boolean().optional(),
    walkHomeFromGrade: z.string().optional(),
    noCollectPlace: z.string().optional(),
    stopWaitMinutes: z.number().int().optional(),
  }).optional(),
  /** A bus aide is required and none is assigned: a trip cannot start. */
  aideMissing: z.boolean().optional(),
  /** The last time someone confirmed this route's bus was empty (flag `acadTransportHandovers`). */
  lastEmptyCheck: z.object({ checkedAt: z.string(), byFirstName: z.string().optional() }).optional(),
  /** On the running trip only: when each rider got on and off, tagged with that trip's id and direction. */
  rides: z.array(z.object({
    tripId: z.string(),
    direction: z.enum(BUS_TRIP_DIRECTIONS),
    studentId: z.string(),
    ...rideTimesShape,
  })),
});
export type MyTripDto = z.infer<typeof myTripSchema>;
export const myTripsResponseSchema = z.object({
  items: z.array(myTripSchema),
  /** The school's day, so a closed day can say so; absent when the calendar cannot be read. */
  today: z.object({
    date: isoDate,
    isSchoolDay: z.boolean(),
    reason: z.string().optional(),
    name: z.string().optional(),
    /** When closed: the next school day within 60 days. */
    nextSchoolDate: isoDate.optional(),
  }).optional(),
});
export type MyTripsResponseDto = z.infer<typeof myTripsResponseSchema>;

const rule = <T extends z.ZodTypeAny>(schema: T) => schema.nullable();

/** #2666 — the school's transport rules; null means the school has not set the rule. */
export const transportRulesShape = {
  busAideRequired: rule(z.boolean()),
  womanAideWhereGirlsRide: rule(z.boolean()),
  emptyBusCheckRequired: rule(z.boolean()),
  stopWaitMinutes: rule(z.number().int().min(1).max(15)),
  /** A grade level code of the school. */
  walkHomeFromGrade: rule(z.string().trim().min(1).max(20)),
  /** Where a child who is not collected goes; they stay on the bus in every case. */
  noCollectPlace: rule(z.string().trim().min(1).max(60)),
  missingToPrincipalMinutes: rule(z.number().int().min(1).max(60)),
  /** School local time, HH:MM. Enforced on family changes to that day's trip home. */
  afternoonChangeCutoff: rule(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM')),
  requiredPapers: rule(z.array(z.enum(VEHICLE_DOCUMENT_TYPES)).max(VEHICLE_DOCUMENT_TYPES.length)),
  paperReminderDays: rule(z.number().int().min(1).max(90)),
  nonStaffCrewTripLogin: rule(z.boolean()),
};
export const transportRulesSchema = z.object(transportRulesShape);
/** Only the rules sent change; null clears one. */
export const updateTransportRulesSchema = z.object({ schoolId: uuid, rules: transportRulesSchema.partial().strict() }).strict();
export type TransportRules = z.infer<typeof transportRulesSchema>;
export type UpdateTransportRulesDto = z.infer<typeof updateTransportRulesSchema>;
export interface TransportRulesView {
  schoolId: string;
  rules: TransportRules;
  updatedAt?: string;
}
