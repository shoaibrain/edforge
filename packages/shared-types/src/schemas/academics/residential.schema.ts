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

export const createResidenceSchema = z.object({
  name,
  /** Who may live here, as data (for example only girls); absent means anyone. */
  restrictedTo: z.array(genderSchema).min(1).max(4).optional(),
  notes: z.string().trim().max(500).optional(),
  /** The school's opt-in hostel fee that each stay here is billed for (finance fee structure). */
  hostelFeeStructureId: z.string().uuid().optional(),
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
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ResidencyResponseDto = z.infer<typeof residencyResponseSchema>;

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
  })
  .refine((v) => Date.parse(v.expectedReturn) > Date.parse(v.expectedOut), { message: 'The return must be after the exit', path: ['expectedReturn'] });
export type CreateResidentialLeaveDto = z.infer<typeof createResidentialLeaveSchema>;

export const decideResidentialLeaveSchema = z.object({
  decision: z.enum(['approve', 'reject']),
  note: note.optional(),
});
export type DecideResidentialLeaveDto = z.infer<typeof decideResidentialLeaveSchema>;

/** Records the actual exit or return; `at` defaults to now and may not be in the future. */
export const residentialLeaveMovementSchema = z.object({
  at: instant.optional(),
  note: note.optional(),
});
export type ResidentialLeaveMovementDto = z.infer<typeof residentialLeaveMovementSchema>;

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
  expectedOut: z.string(),
  expectedReturn: z.string(),
  actualOut: z.string().optional(),
  actualReturn: z.string().optional(),
  overdue: z.boolean(),
  requestedBy: z.string(),
  decidedBy: z.string().optional(),
  decidedAt: z.string().optional(),
  decisionNote: z.string().optional(),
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
