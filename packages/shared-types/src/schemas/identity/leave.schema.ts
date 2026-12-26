/**
 * Leave Schemas - Identity Service
 * 
 * Zod schemas for staff leave management.
 * Handles leave requests, approvals, and balance tracking.
 */

import { z } from 'zod';
import { 
  dateSchema, 
  isoDateSchema,
  createPaginatedResponseSchema 
} from '../common';

// ============================================
// Enums
// ============================================

/**
 * Leave type categories
 */
export const leaveTypeSchema = z.enum([
  'annual',           // Vacation/PTO
  'sick',             // Sick leave
  'personal',         // Personal days
  'bereavement',      // Family death
  'maternity',        // Maternity leave
  'paternity',        // Paternity leave
  'family_medical',   // FMLA
  'jury_duty',        // Jury service
  'military',         // Military leave
  'professional_development', // Training/conferences
  'sabbatical',       // Extended leave
  'unpaid',           // Unpaid leave
  'other',
]);
export type LeaveType = z.infer<typeof leaveTypeSchema>;

/**
 * Leave request status
 */
export const leaveStatusSchema = z.enum([
  'pending',
  'approved',
  'rejected',
  'cancelled',
  'in_progress',  // Currently on leave
  'completed',    // Leave period ended
]);
export type LeaveStatus = z.infer<typeof leaveStatusSchema>;

/**
 * Leave duration type
 */
export const leaveDurationTypeSchema = z.enum([
  'full_day',
  'half_day_am',
  'half_day_pm',
  'hours',
]);
export type LeaveDurationType = z.infer<typeof leaveDurationTypeSchema>;

// ============================================
// Create Leave Request Schema
// ============================================

export const createLeaveRequestSchema = z.object({
  leaveType: leaveTypeSchema,
  startDate: dateSchema,
  endDate: dateSchema,
  durationType: leaveDurationTypeSchema.default('full_day'),
  
  // For partial day leaves
  hours: z.number().min(0.5).max(24).optional(),
  
  // Request details
  reason: z.string().max(500).optional(),
  notes: z.string().max(1000).optional(),
  
  // Documentation
  documentUrl: z.string().url().optional(),
  documentFileName: z.string().max(255).optional(),
  
  // Substitute/coverage
  substituteStaffId: z.string().uuid().optional(),
  coverageNotes: z.string().max(500).optional(),
  
  // Emergency contact during leave
  emergencyContact: z.object({
    name: z.string().max(100),
    phone: z.string().max(24),
    email: z.string().email().optional(),
  }).optional(),
});

// Base schema without refinement for partial usage
const baseLeaveRequestSchema = createLeaveRequestSchema;

// Add date validation refinement
export const createLeaveRequestWithValidationSchema = createLeaveRequestSchema.refine(
  data => new Date(data.endDate) >= new Date(data.startDate),
  { message: 'End date must be on or after start date' }
);

export type CreateLeaveRequestDto = z.infer<typeof createLeaveRequestWithValidationSchema>;

// ============================================
// Update Leave Request Schema
// ============================================

export const updateLeaveRequestSchema = baseLeaveRequestSchema.partial().refine(
  data => {
    if (data.startDate && data.endDate) {
      return new Date(data.endDate) >= new Date(data.startDate);
    }
    return true;
  },
  { message: 'End date must be on or after start date' }
);

export type UpdateLeaveRequestDto = z.infer<typeof updateLeaveRequestSchema>;

// ============================================
// Cover per period, and history (#2696)
// ============================================

export const LEAVE_CLASS_COVER_MAX = 200;

const leaveClassCoverKeySchema = z.object({
  date: dateSchema,
  sectionId: z.string().uuid(),
  classPeriodId: z.string().min(1).max(100),
});

export const leaveClassCoverSchema = leaveClassCoverKeySchema.extend({
  substituteStaffId: z.string().uuid(),
  substituteName: z.string().optional(),
});
export type LeaveClassCoverDto = z.infer<typeof leaveClassCoverSchema>;

/** `PUT /staff/{staffId}/leave/{leaveId}/cover` replaces every per-period cover of the request. */
export const setLeaveClassCoverSchema = z.object({
  items: z.array(leaveClassCoverKeySchema.extend({ substituteStaffId: z.string().uuid() })).max(LEAVE_CLASS_COVER_MAX),
  /** The `updatedAt` the caller read; a stale one is 409. */
  expectedUpdatedAt: z.string().min(1),
}).refine(
  (v) => new Set(v.items.map((i) => `${i.date}|${i.sectionId}|${i.classPeriodId}`)).size === v.items.length,
  { message: 'One cover teacher per date, classroom and period', path: ['items'] },
);
export type SetLeaveClassCoverDto = z.infer<typeof setLeaveClassCoverSchema>;

export const reopenLeaveSchema = z.object({ note: z.string().trim().min(1).max(500).optional() });
export type ReopenLeaveDto = z.infer<typeof reopenLeaveSchema>;

export const leaveHistoryEntrySchema = z.object({
  action: z.literal('reopened'),
  /** The answer that was undone. */
  from: z.enum(['approved', 'rejected']),
  at: z.string(),
  by: z.string(),
  decidedBy: z.string().optional(),
  decidedAt: z.string().optional(),
  rejectionReason: z.string().optional(),
  note: z.string().optional(),
});
export type LeaveHistoryEntryDto = z.infer<typeof leaveHistoryEntrySchema>;

// ============================================
// Leave Request Response Schema
// ============================================

export const leaveRequestResponseSchema = z.object({
  // Identifiers
  leaveId: z.string().uuid(),
  staffId: z.string().uuid(),
  staffName: z.string(),
  tenantId: z.string().uuid(),
  schoolId: z.string().uuid(),
  schoolName: z.string().optional(),
  
  // Leave Details
  leaveType: leaveTypeSchema,
  startDate: z.string(),
  endDate: z.string(),
  durationType: leaveDurationTypeSchema,
  hours: z.number().optional(),
  totalDays: z.number(),
  totalHours: z.number().optional(),
  
  // Request
  reason: z.string().optional(),
  notes: z.string().optional(),
  documentUrl: z.string().optional(),
  
  // Status
  status: leaveStatusSchema,
  
  // Approval workflow
  approvedBy: z.string().uuid().optional(),
  approvedByName: z.string().optional(),
  approvedAt: z.string().optional(),
  rejectionReason: z.string().optional(),
  
  // Substitute
  substituteStaffId: z.string().optional(),
  substituteStaffName: z.string().optional(),
  classCover: z.array(leaveClassCoverSchema).optional(),
  history: z.array(leaveHistoryEntrySchema).optional(),
  coverageNotes: z.string().optional(),
  
  // Emergency contact
  emergencyContact: z.object({
    name: z.string(),
    phone: z.string(),
    email: z.string().optional(),
  }).optional(),
  
  // Metadata
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type LeaveRequestResponseDto = z.infer<typeof leaveRequestResponseSchema>;

// ============================================
// Leave List Response
// ============================================

export const leaveListResponseSchema = createPaginatedResponseSchema(leaveRequestResponseSchema);
export type LeaveListResponseDto = z.infer<typeof leaveListResponseSchema>;

// ============================================
// Leave Filter Schema
// ============================================

export const leaveFilterSchema = z.object({
  staffId: z.string().uuid().optional(),
  schoolId: z.string().uuid().optional(),
  leaveType: leaveTypeSchema.optional(),
  status: leaveStatusSchema.optional(),
  startDateFrom: dateSchema.optional(),
  startDateTo: dateSchema.optional(),
  limit: z.coerce.number().min(1).max(100).default(20),
  cursor: z.string().optional(),
});

export type LeaveFilterDto = z.infer<typeof leaveFilterSchema>;

/**
 * GET /schools/:schoolId/leave?involving=me — leave the caller is away on or
 * covers, without the HR detail (reason, notes, documents, emergency contact).
 */
export const leaveCoverItemSchema = z.object({
  leaveId: z.string(),
  schoolId: z.string(),
  staffId: z.string(),
  staffName: z.string(),
  substituteStaffId: z.string().nullable(),
  substituteStaffName: z.string().nullable(),
  startDate: z.string(),
  endDate: z.string(),
  durationType: leaveDurationTypeSchema,
  hours: z.number().nullable(),
  status: leaveStatusSchema,
  coverageNotes: z.string().nullable(),
  classCover: z.array(leaveClassCoverSchema).optional(),
});
export type LeaveCoverItemDto = z.infer<typeof leaveCoverItemSchema>;

// ============================================
// School leave (GET /schools/{schoolId}/leave)
// ============================================

const leaveIsoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD');
export const SCHOOL_LEAVE_MAX_RANGE_DAYS = 400;

/** `view=counts` gives approved leave per day with no names; `involving=me` gives the caller's own leave and the leave they cover; `view=cover` (`acadStaffCoverRead`) gives staff who covers whom, without reasons. */
export const schoolLeaveQuerySchema = z
  .object({
    from: leaveIsoDay,
    to: leaveIsoDay,
    status: leaveStatusSchema.optional(),
    view: z.enum(['counts', 'cover']).optional(),
    involving: z.enum(['me']).optional(),
  })
  .refine((q) => q.from <= q.to, { message: 'from must be on or before to', path: ['to'] })
  .refine((q) => (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000 <= SCHOOL_LEAVE_MAX_RANGE_DAYS, {
    message: `the range can span at most ${SCHOOL_LEAVE_MAX_RANGE_DAYS} days`,
    path: ['to'],
  })
  .refine((q) => q.view !== 'cover' || (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000 < 7, {
    message: 'view=cover spans at most 7 days',
    path: ['to'],
  });
export type SchoolLeaveQueryDto = z.infer<typeof schoolLeaveQuerySchema>;

export const schoolLeaveListResponseSchema = z.object({ items: z.array(leaveRequestResponseSchema), truncated: z.boolean() });
export const schoolLeaveCountsResponseSchema = z.object({
  items: z.array(z.object({ date: z.string(), count: z.number() })),
  truncated: z.boolean(),
});
export const schoolLeaveInvolvingMeResponseSchema = z.object({ items: z.array(leaveCoverItemSchema), truncated: z.boolean() });
export type SchoolLeaveListResponse = z.infer<typeof schoolLeaveListResponseSchema>;
export type SchoolLeaveCountsResponse = z.infer<typeof schoolLeaveCountsResponseSchema>;
export type SchoolLeaveInvolvingMeResponse = z.infer<typeof schoolLeaveInvolvingMeResponseSchema>;
/** Which shape comes back depends on the query: `view=counts`, `involving=me`, or neither. */
export type SchoolLeaveResponse = SchoolLeaveListResponse | SchoolLeaveCountsResponse | SchoolLeaveInvolvingMeResponse;

// ============================================
// Approve/Reject Leave Schema
// ============================================

export const approveLeaveSchema = z.object({
  approvalNotes: z.string().max(500).optional(),
  /** Who covers; must be another active staff member at the leave's school. */
  substituteStaffId: z.string().uuid().optional(),
});

export type ApproveLeaveDto = z.infer<typeof approveLeaveSchema>;

export const rejectLeaveSchema = z.object({
  rejectionReason: z.string().min(1).max(500),
});

export type RejectLeaveDto = z.infer<typeof rejectLeaveSchema>;

// ============================================
// Leave Balance Schema
// ============================================

export const leaveBalanceSchema = z.object({
  staffId: z.string().uuid(),
  fiscalYear: z.string(),  // e.g., "2025-2026"
  
  balances: z.array(z.object({
    leaveType: leaveTypeSchema,
    accrued: z.number(),          // Total accrued
    used: z.number(),             // Total used
    pending: z.number(),          // Pending approval
    available: z.number(),        // Available to use
    carryOver: z.number().optional(), // From previous year
  })),
  
  lastUpdated: z.string(),
});

export type LeaveBalanceDto = z.infer<typeof leaveBalanceSchema>;

// ============================================
// Leave Summary (for dashboard)
// ============================================

export const leaveSummarySchema = z.object({
  staffId: z.string().uuid(),
  staffName: z.string(),
  schoolId: z.string().uuid(),
  
  // Current year stats
  totalDaysTaken: z.number(),
  totalDaysRemaining: z.number(),
  pendingRequests: z.number(),
  
  // Upcoming
  upcomingLeave: z.array(z.object({
    leaveId: z.string().uuid(),
    leaveType: leaveTypeSchema,
    startDate: z.string(),
    endDate: z.string(),
    status: leaveStatusSchema,
  })).optional(),
});

export type LeaveSummaryDto = z.infer<typeof leaveSummarySchema>;

// ============================================
// Cancel Leave Schema
// ============================================

export const cancelLeaveSchema = z.object({
  cancellationReason: z.string().min(1).max(500),
});

export type CancelLeaveDto = z.infer<typeof cancelLeaveSchema>;
