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
export const RESIDENCY_FEE_SYNC_STATES = ['pending', 'done'] as const;

const name = z.string().trim().min(1).max(80);
const bedLabel = z.string().trim().min(1).max(20);

export const RESIDENCE_MAX_WARDENS = 10;
const wardenStaffIds = z
  .array(z.string().trim().min(1).max(64))
  .max(RESIDENCE_MAX_WARDENS)
  .refine((ids) => new Set(ids).size === ids.length, { message: 'A warden is listed once' });

export const createResidenceSchema = z.object({
  name,
  /** Who may live here, as data (for example only girls); absent means anyone. */
  restrictedTo: z.array(genderSchema).min(1).max(4).optional(),
  notes: z.string().trim().max(500).optional(),
  /** The school's opt-in hostel fee that each stay here is billed for (finance fee structure). */
  hostelFeeStructureId: z.string().uuid().optional(),
  /** Staff (identity staff ids) who keep this residence: roll call, leave exits and returns, its rooms and boarders. */
  wardenStaffIds: wardenStaffIds.optional(),
});
export type CreateResidenceDto = z.infer<typeof createResidenceSchema>;

export const updateResidenceSchema = createResidenceSchema
  .extend({
    restrictedTo: z.array(genderSchema).max(4).optional(),
    isActive: z.boolean().optional(),
    /** null unlinks; stays already billed keep their fee until they move or end. */
    hostelFeeStructureId: z.string().uuid().nullable().optional(),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to change' });
export type UpdateResidenceDto = z.infer<typeof updateResidenceSchema>;

export const RESIDENCE_ROOM_SIDES = ['left', 'right'] as const;
export const RESIDENCE_ROOM_RULES = ['gender', 'gradeLevel'] as const;
export const RESIDENCE_ROOM_RULE_WARNINGS = ['ROOM_RULE_MISMATCH', 'ROOM_RULE_UNKNOWN'] as const;

/**
 * #2440 — where a room sits, who it suits and why it is out of use; behind
 * `acadResidenceRoomRules`. A room that suits someone else is a warning when
 * a bed is given, never a refusal. Grade levels are the school's own codes.
 * On a save, null clears a field and leaving it out keeps what the room has.
 */
const residenceRoomRuleFields = {
  floor: z.string().trim().min(1).max(40).nullable().optional(),
  /** Its place along the corridor: which side, and the order from the stairs or entrance. */
  position: z.object({ side: z.enum(RESIDENCE_ROOM_SIDES).optional(), order: z.number().int().min(0).max(999) }).nullable().optional(),
  /** `gender` is judged like the residence's `restrictedTo`, on the student's gender. */
  suits: z.object({
    gender: genderSchema.optional(),
    gradeLevels: z.array(z.string().trim().min(1).max(40)).min(1).max(20).optional(),
  }).refine((v) => v.gender !== undefined || v.gradeLevels !== undefined, { message: 'Say who the room suits' }).nullable().optional(),
  /**
   * Saving it sets the room's status to maintenance. `until` is for display
   * only: the room is back in use when it is saved as available, never by
   * itself on that date. A save with status available and no `outOfUse`
   * clears it.
   */
  outOfUse: z.object({ reason: z.string().trim().min(1).max(200), until: dateSchema.optional() }).nullable().optional(),
};

export const saveResidenceRoomSchema = z.object({
  name,
  /** Bed (place) labels in the room, unique within it. */
  beds: z
    .array(bedLabel)
    .min(1)
    .max(RESIDENCE_ROOM_MAX_BEDS)
    .refine((b) => new Set(b.map((x) => x.toUpperCase())).size === b.length, { message: 'Bed labels must be unique in the room' }),
  status: z.enum(RESIDENCE_ROOM_STATUSES).default('available'),
  ...residenceRoomRuleFields,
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
  /** Only stays whose billing period has not yet reached finance. */
  feeSync: z.literal('pending').optional(),
});
export type ListResidenciesQueryDto = z.infer<typeof listResidenciesQuerySchema>;

export const residenceResponseSchema = z.object({
  residenceId: z.string(),
  schoolId: z.string(),
  name: z.string(),
  restrictedTo: z.array(genderSchema).optional(),
  notes: z.string().optional(),
  isActive: z.boolean(),
  hostelFeeStructureId: z.string().optional(),
  wardenStaffIds: z.array(z.string()).optional(),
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
  floor: z.string().optional(),
  position: z.object({ side: z.enum(RESIDENCE_ROOM_SIDES).optional(), order: z.number().int() }).optional(),
  suits: z.object({ gender: genderSchema.optional(), gradeLevels: z.array(z.string()).optional() }).optional(),
  outOfUse: z.object({ reason: z.string(), until: z.string().optional() }).optional(),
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
  /**
   * The hostel fee this stay is billed for. `from` is the first billed day (a move
   * to a residence with the same fee keeps it); `sync` is pending until finance
   * has the period, and a pending stay is resent with POST .../fee-sync.
   */
  fee: z.object({
    feeStructureId: z.string(),
    from: z.string(),
    sync: z.enum(RESIDENCY_FEE_SYNC_STATES),
    /** The stay ended by a move to a residence with the same fee: the next stay carries it. */
    handedOn: z.boolean().optional(),
  }).optional(),
  /**
   * #2440 — on a start or move, the bed was given anyway: MISMATCH when the
   * student does not meet the room's rule, UNKNOWN when their gender or grade
   * could not be read to judge it.
   */
  warnings: z.array(z.object({
    code: z.enum(RESIDENCE_ROOM_RULE_WARNINGS),
    meta: z.object({ rule: z.enum(RESIDENCE_ROOM_RULES) }),
  })).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ResidencyResponseDto = z.infer<typeof residencyResponseSchema>;

// ── Hostel fee preview (#2391) ───────────────────────────────────────────────

/** A boarder's hostel fee for one billing period, worked out the way the invoice bills it. */
export const hostelFeePreviewQuerySchema = z.object({
  /** The academic year's name or id. */
  academicYear: z.string().trim().min(1).max(50),
  /** The same label an invoice carries: a month such as `2027-01` or `January 2027`, or a term name. */
  billingPeriod: z.string().trim().min(1).max(50),
});
export type HostelFeePreviewQueryDto = z.infer<typeof hostelFeePreviewQuerySchema>;

export const hostelFeePreviewItemSchema = z.object({
  feeStructureId: z.string(),
  feeName: z.string(),
  frequency: z.string(),
  /** The billing period's days, both ends included. */
  period: z.object({ start: dateSchema, end: dateSchema }),
  periodDays: z.number().int(),
  /** Days of the period a stay covers, each day counted once. */
  coveredDays: z.number().int(),
  /** The covered days as date ranges inside the period. */
  stays: z.array(z.object({ from: dateSchema, to: dateSchema })),
  feeAmount: z.number(),
  /** What the invoice bills for this fee: `feeAmount - discount`. */
  amount: z.number(),
  discount: z.number(),
  /** The invoice that already bills this fee for the period, if any. */
  billedOn: z.object({ invoiceId: z.string(), invoiceNumber: z.string() }).nullable(),
});
export type HostelFeePreviewItemDto = z.infer<typeof hostelFeePreviewItemSchema>;

export const hostelFeePreviewResponseSchema = z.object({
  studentId: z.string(),
  academicYear: z.string(),
  billingPeriod: z.string(),
  currency: z.string(),
  /** Empty when no stay touches the period. */
  items: z.array(hostelFeePreviewItemSchema),
  total: z.number(),
});
export type HostelFeePreviewResponseDto = z.infer<typeof hostelFeePreviewResponseSchema>;

// ── Leave of absence (out-pass, exeat, home visit: labels only) ─────────────

export const RESIDENTIAL_LEAVE_STATUSES = ['requested', 'approved', 'rejected', 'cancelled', 'out', 'returned'] as const;
/** A leave that still holds the student: at most one per student. */
export const RESIDENTIAL_LEAVE_OPEN_STATUSES = ['requested', 'approved', 'out'] as const;

const instant = z.string().datetime({ offset: true });
const note = z.string().trim().max(500);

export const createResidentialLeaveSchema = z
  .object({
    studentId: z.string().uuid(),
    expectedOut: instant,
    expectedReturn: instant,
    reason: z.string().trim().min(1).max(500),
    destination: z.string().trim().max(200).optional(),
    /** Who collects the student, as written on the pass. */
    collectedBy: z.string().trim().max(120).optional(),
    /** The person from the student's collectors list; needed instead of `collectedBy` once the late-back switch is on. */
    collectorId: z.string().uuid().optional(),
  })
  .refine((v) => Date.parse(v.expectedReturn) > Date.parse(v.expectedOut), { message: 'The return must be after the exit', path: ['expectedReturn'] });
export type CreateResidentialLeaveDto = z.infer<typeof createResidentialLeaveSchema>;

/** A student or a guardian asking for a pass. Who collects stays with the school. */
export const familyResidentialLeaveSchema = z
  .object({
    expectedOut: instant,
    expectedReturn: instant,
    reason: z.string().trim().min(1).max(500),
    destination: z.string().trim().max(200).optional(),
  })
  .strict()
  .refine((v) => Date.parse(v.expectedReturn) > Date.parse(v.expectedOut), { message: 'The return must be after the exit', path: ['expectedReturn'] });
export type FamilyResidentialLeaveDto = z.infer<typeof familyResidentialLeaveSchema>;

export const familyLeaveAgreementSchema = z.object({ decision: z.enum(['agree', 'decline']) }).strict();
export type FamilyLeaveAgreementDto = z.infer<typeof familyLeaveAgreementSchema>;

/** What a student or guardian reads of a pass: no staff ids or staff notes. */
export interface FamilyResidentialPass {
  leaveId: string;
  status: (typeof RESIDENTIAL_LEAVE_STATUSES)[number];
  familyAgreement?: 'waiting' | 'agreed' | 'declined';
  reason: string;
  destination?: string;
  expectedOut: string;
  expectedReturn: string;
}

export interface StudentRoomResponse {
  room: { residenceName: string; roomName: string; bed: string; roommates: Array<{ firstName: string; bed: string }> } | null;
  passes: FamilyResidentialPass[];
}

export const decideResidentialLeaveSchema = z.object({
  decision: z.enum(['approve', 'reject']),
  note: note.optional(),
});
export type DecideResidentialLeaveDto = z.infer<typeof decideResidentialLeaveSchema>;

/** Records the actual exit or return; `at` defaults to now and may not be in the future. */
export const residentialLeaveMovementSchema = z.object({
  at: instant.optional(),
  note: note.optional(),
  /** Read on mark-out only: who from the collectors list takes the student. */
  collectorId: z.string().uuid().optional(),
});
export type ResidentialLeaveMovementDto = z.infer<typeof residentialLeaveMovementSchema>;

export const extendResidentialLeaveSchema = z.object({ expectedReturn: instant, note: note.optional() }).strict();
export type ExtendResidentialLeaveDto = z.infer<typeof extendResidentialLeaveSchema>;

/** The exit may name who actually came, which is checked before it is recorded. */
export const residentialLeaveExitSchema = residentialLeaveMovementSchema.extend({ collectedBy: z.string().trim().min(1).max(120).optional() });
export type ResidentialLeaveExitDto = z.infer<typeof residentialLeaveExitSchema>;

export const cancelResidentialLeaveSchema = z.object({ note: note.optional() });
export type CancelResidentialLeaveDto = z.infer<typeof cancelResidentialLeaveSchema>;

export const listResidentialLeavesQuerySchema = z.object({
  status: z.enum([...RESIDENTIAL_LEAVE_STATUSES, 'open', 'all']).default('open'),
  studentId: z.string().uuid().optional(),
  /** Only leaves past their expected return and not yet back. */
  overdue: z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean()).optional(),
});
export type ListResidentialLeavesQueryDto = z.infer<typeof listResidentialLeavesQuerySchema>;

export const residentialLeaveResponseSchema = z.object({
  leaveId: z.string(),
  schoolId: z.string(),
  studentId: z.string(),
  studentName: z.string().optional(),
  residencyId: z.string(),
  residenceId: z.string(),
  status: z.enum(RESIDENTIAL_LEAVE_STATUSES),
  reason: z.string(),
  destination: z.string().optional(),
  collectedBy: z.string().optional(),
  collectorId: z.string().optional(),
  /** When the wardens, then the guardians, were told the student was not back. */
  lateNoticeAt: z.string().optional(),
  familyLateNoticeAt: z.string().optional(),
  /** `collectedBy` against the student's record: on the list, not on it, or someone who must not collect. */
  collectorCheck: z.enum(['listed', 'not_listed', 'blocked']).optional(),
  expectedOut: z.string(),
  expectedReturn: z.string(),
  actualOut: z.string().optional(),
  actualReturn: z.string().optional(),
  overdue: z.boolean(),
  requestedBy: z.string(),
  decidedBy: z.string().optional(),
  decidedAt: z.string().optional(),
  decisionNote: z.string().optional(),
  /** Set on a pass the family asked for; `waiting` until a guardian agrees. */
  familyAgreement: z.enum(['waiting', 'agreed', 'declined']).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ResidentialLeaveResponseDto = z.infer<typeof residentialLeaveResponseSchema>;

// ── Roll call (a residence's head count at set times of day) ────────────────

export const ROLL_CALL_SESSIONS = ['morning', 'evening', 'night'] as const;
export const ROLL_CALL_MARKS = ['present', 'absent', 'late', 'excused'] as const;
export const ROLL_CALL_MAX_MARKS = 400;

/** Path parameters of a roll call: the school's local date and the session. */
export const rollCallKeySchema = z.object({
  date: dateSchema,
  session: z.enum(ROLL_CALL_SESSIONS),
});
export type RollCallKeyDto = z.infer<typeof rollCallKeySchema>;

export const saveRollCallSchema = z.object({
  /** The version the sheet was read at (0 for a roll call not yet taken); a stale version is refused. */
  version: z.number().int().min(0),
  marks: z
    .array(z.object({
      studentId: z.string().uuid(),
      mark: z.enum(ROLL_CALL_MARKS),
      note: z.string().trim().max(200).optional(),
    }))
    .min(1)
    .max(ROLL_CALL_MAX_MARKS)
    .refine((m) => new Set(m.map((x) => x.studentId)).size === m.length, { message: 'Each student is marked once' }),
});
export type SaveRollCallDto = z.infer<typeof saveRollCallSchema>;

export const rollCallSheetResponseSchema = z.object({
  schoolId: z.string(),
  residenceId: z.string(),
  date: z.string(),
  session: z.enum(ROLL_CALL_SESSIONS),
  /** 0 until the roll call is first saved. */
  version: z.number().int(),
  takenBy: z.string().optional(),
  takenAt: z.string().optional(),
  residents: z.array(z.object({
    studentId: z.string(),
    studentName: z.string().optional(),
    residencyId: z.string(),
    roomId: z.string(),
    roomName: z.string().optional(),
    bed: z.string(),
    /** Set when a leave of absence covers this date: the student is accounted for and raises no alert. */
    leave: z.object({ leaveId: z.string(), status: z.enum(RESIDENTIAL_LEAVE_STATUSES) }).optional(),
    mark: z.enum(ROLL_CALL_MARKS).optional(),
    note: z.string().optional(),
  })),
  counts: z.object({
    residents: z.number().int(),
    onLeave: z.number().int(),
    present: z.number().int(),
    late: z.number().int(),
    excused: z.number().int(),
    absent: z.number().int(),
    unmarked: z.number().int(),
  }),
});
export type RollCallSheetResponseDto = z.infer<typeof rollCallSheetResponseSchema>;

export const rollCallAlertsQuerySchema = z.object({
  date: dateSchema,
  session: z.enum(ROLL_CALL_SESSIONS).default('night'),
});
export type RollCallAlertsQueryDto = z.infer<typeof rollCallAlertsQuerySchema>;

/** Who needs following up for one session across the school's open residences. */
export const rollCallAlertsResponseSchema = z.object({
  date: z.string(),
  session: z.enum(ROLL_CALL_SESSIONS),
  absent: z.array(z.object({
    studentId: z.string(),
    studentName: z.string().optional(),
    residenceId: z.string(),
    residenceName: z.string(),
    note: z.string().optional(),
  })),
  /** Open residences with residents whose roll call for this session has not been saved. */
  notTaken: z.array(z.object({ residenceId: z.string(), residenceName: z.string(), residents: z.number().int() })),
});
export type RollCallAlertsResponseDto = z.infer<typeof rollCallAlertsResponseSchema>;

// ── Dining (meal plans, diets, meals served) ────────────────────────────────

/** Meal keys; the school's own words for them are display labels. */
export const MEALS = ['breakfast', 'lunch', 'snacks', 'dinner'] as const;
export const DIETS = ['vegetarian', 'non_vegetarian', 'eggetarian', 'vegan', 'jain', 'other'] as const;
export const MEAL_SERVE_MAX = 400;

const meals = z
  .array(z.enum(MEALS))
  .min(1)
  .refine((m) => new Set(m).size === m.length, { message: 'Each meal is listed once' });

export const createMealPlanSchema = z.object({
  name,
  meals,
  notes: z.string().trim().max(500).optional(),
});
export type CreateMealPlanDto = z.infer<typeof createMealPlanSchema>;

export const updateMealPlanSchema = createMealPlanSchema
  .extend({ isActive: z.boolean() })
  .partial()
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to change' });
export type UpdateMealPlanDto = z.infer<typeof updateMealPlanSchema>;

export const mealPlanResponseSchema = z.object({
  mealPlanId: z.string(),
  schoolId: z.string(),
  name: z.string(),
  meals: z.array(z.enum(MEALS)),
  notes: z.string().optional(),
  isActive: z.boolean(),
  /** Students whose subscription to the plan has not ended. */
  members: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type MealPlanResponseDto = z.infer<typeof mealPlanResponseSchema>;

/** Puts a student on a plan (replacing any current one) with their diet. Any student of the school may eat, boarder or not. */
export const setMealSubscriptionSchema = z.object({
  mealPlanId: z.string().uuid(),
  from: dateSchema,
  diet: z.enum(DIETS).optional(),
  /** Allergies or foods to avoid, as the kitchen should read them. */
  allergies: z.string().trim().max(300).optional(),
});
export type SetMealSubscriptionDto = z.infer<typeof setMealSubscriptionSchema>;

export const endMealSubscriptionSchema = z.object({ to: dateSchema });
export type EndMealSubscriptionDto = z.infer<typeof endMealSubscriptionSchema>;

export const listMealSubscriptionsQuerySchema = z.object({
  mealPlanId: z.string().uuid().optional(),
  /** Ended subscriptions too. */
  all: z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean()).default(false),
});
export type ListMealSubscriptionsQueryDto = z.infer<typeof listMealSubscriptionsQuerySchema>;

export const mealSubscriptionResponseSchema = z.object({
  studentId: z.string(),
  studentName: z.string().optional(),
  mealPlanId: z.string(),
  from: z.string(),
  to: z.string().optional(),
  diet: z.enum(DIETS).optional(),
  allergies: z.string().optional(),
  updatedAt: z.string(),
});
export type MealSubscriptionResponseDto = z.infer<typeof mealSubscriptionResponseSchema>;

/** Path parameters of a meal sitting: the school's local date and the meal. */
export const mealKeySchema = z.object({ date: dateSchema, meal: z.enum(MEALS) });
export type MealKeyDto = z.infer<typeof mealKeySchema>;

const studentIds = z.array(z.string().uuid()).max(MEAL_SERVE_MAX);

export const saveMealServiceSchema = z
  .object({
    /** The version the sheet was read at (0 before the first save); a stale version is refused. */
    version: z.number().int().min(0),
    served: studentIds.default([]),
    /** Taken back off the sheet (marked by mistake). */
    unserved: studentIds.default([]),
    /** Meals given to people with no subscription (visitors, staff). */
    guests: z.number().int().min(0).max(1000).optional(),
  })
  .refine((v) => !v.served.some((id) => v.unserved.includes(id)), { message: 'A student cannot be served and unserved at once' });
export type SaveMealServiceDto = z.infer<typeof saveMealServiceSchema>;

const dietCounts = z.record(z.enum([...DIETS, 'unspecified']), z.number().int());

export const mealSheetResponseSchema = z.object({
  schoolId: z.string(),
  date: z.string(),
  meal: z.enum(MEALS),
  version: z.number().int(),
  guests: z.number().int(),
  diners: z.array(z.object({
    studentId: z.string(),
    studentName: z.string().optional(),
    mealPlanId: z.string(),
    diet: z.enum(DIETS).optional(),
    allergies: z.string().optional(),
    /** Away on a residential leave that day: not expected. */
    onLeave: z.boolean(),
    served: z.boolean(),
  })),
  counts: z.object({ expected: z.number().int(), onLeave: z.number().int(), served: z.number().int(), byDiet: dietCounts }),
});
export type MealSheetResponseDto = z.infer<typeof mealSheetResponseSchema>;

export const mealHeadcountQuerySchema = z.object({ date: dateSchema });
export type MealHeadcountQueryDto = z.infer<typeof mealHeadcountQuerySchema>;

/** What the kitchen should cook for a day: expected diners per meal, by diet, without students away on leave. */
export const mealHeadcountResponseSchema = z.object({
  date: z.string(),
  meals: z.array(z.object({
    meal: z.enum(MEALS),
    expected: z.number().int(),
    onLeave: z.number().int(),
    byDiet: dietCounts,
    allergies: z.number().int(),
    served: z.number().int(),
    guests: z.number().int(),
  })),
});
export type MealHeadcountResponseDto = z.infer<typeof mealHeadcountResponseSchema>;
