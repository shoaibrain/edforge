/**
 * Family Group Schemas — EPIC-FB Sprint FB-1.1
 *
 * FamilyGroup lives in academics (the people domain owns relationships).
 * A family links students within ONE school so operators can answer
 * "students in family X" — the prerequisite for family-level billing
 * agreements (finance resolves families via the academics API and
 * snapshots what it needs; it never reads the academics table directly).
 *
 * V1 invariants (service-enforced; see epic §3.1):
 *   - a student belongs to at most one family
 *   - same-school families only (matches the school-scoped operator UI)
 *
 * @see docs/family-billing/family-billing-agreements-epic.md §3.1
 */

import { z } from 'zod';
import { uuidSchema, emailSchema, isoDateSchema } from '../common';
import { studentStatusSchema } from './student.schema';
import { guardianDirectoryItemSchema } from './student-relationships.schema';

// ============================================
// Primary contact
// ============================================

/**
 * The family's primary contact — a display/communication snapshot, NOT a
 * foreign key to an identity User or a student's embedded guardian. Live
 * pilot data carries no guardian emails/phones (epic §4.7 L4), so this is
 * operator-entered.
 */
export const familyPrimaryContactSchema = z.object({
  name: z.string().min(1).max(120),
  phone: z.string().max(20).optional(),
  email: emailSchema.optional(),
});

export type FamilyPrimaryContactDto = z.infer<typeof familyPrimaryContactSchema>;

// ============================================
// Response
// ============================================

export const familyResponseSchema = z.object({
  id: uuidSchema,
  schoolId: uuidSchema,
  /** Operator-facing family label, e.g. "Adhikari family". */
  name: z.string().min(1).max(120),
  primaryContact: familyPrimaryContactSchema,
  /**
   * #1625 — the Contact (`contact.schema`) who pays for this family. When set,
   * `primaryContact` is kept in sync with that Contact on every Contact edit.
   */
  payerContactId: uuidSchema.optional(),
  notes: z.string().max(500).optional(),

  // P1d — `isActive` (soft-delete flag) is intentionally NOT in the response
  // DTO. Deactivated families are filtered server-side; the flag stays on the
  // entity + filter schemas only. See CLAUDE.md "Two orthogonal axes".
  createdBy: z.string(),
  createdAt: isoDateSchema,
  updatedAt: isoDateSchema,
});

export type FamilyResponseDto = z.infer<typeof familyResponseSchema>;

// ============================================
// Create / Update
// ============================================

/**
 * #1625 — give `primaryContact`, or `payerContactId` and the server derives
 * `primaryContact` from that Contact. One of the two is required (checked by
 * the service, so the schema stays a plain object for its DTO class).
 */
export const createFamilySchema = z.object({
  schoolId: uuidSchema,
  name: z.string().min(1).max(120),
  primaryContact: familyPrimaryContactSchema.optional(),
  payerContactId: uuidSchema.optional(),
  notes: z.string().max(500).optional(),
});

export type CreateFamilyDto = z.infer<typeof createFamilySchema>;

/**
 * The create body with the payer rule applied, for clients to validate before
 * calling (#1633). `createFamilySchema` stays a plain object: it backs a DTO
 * class and admission's `.omit`. The service check (`FAMILY_CONTACT_REQUIRED`)
 * stays the final guard.
 */
export const createFamilyRequestSchema = createFamilySchema.refine(
  (v) => !!v.primaryContact || !!v.payerContactId,
  { path: ['primaryContact'], message: 'Name the payer: primaryContact or payerContactId' },
);

/**
 * Partial update. Identity fields (`id`, `schoolId`) are immutable —
 * they come from the route, never the body.
 */
export const updateFamilySchema = z.object({
  name: z.string().min(1).max(120).optional(),
  primaryContact: familyPrimaryContactSchema.optional(),
  /** #1625 — a Contact id links the payer; `null` unlinks it and keeps `primaryContact` as typed. */
  payerContactId: uuidSchema.nullable().optional(),
  notes: z.string().max(500).optional(),
});

export type UpdateFamilyDto = z.infer<typeof updateFamilySchema>;

// ============================================
// Detail (#1625)
// ============================================

/**
 * One adult across the family's children, gathered from their guardians:
 * by Contact when the guardian row carries `contactId`, else by the
 * directory key. `isPayer` marks the family's `payerContactId`.
 */
export const familyGuardianSummarySchema = z.object({
  key: z.string(),
  contactId: z.string().optional(),
  firstName: z.string(),
  lastName: z.string(),
  phone: z.string().optional(),
  email: z.string().optional(),
  contactMasked: z.boolean(),
  relationships: z.array(z.string()),
  studentIds: z.array(z.string()),
  isPayer: z.boolean(),
});
export type FamilyGuardianSummaryDto = z.infer<typeof familyGuardianSummarySchema>;

/** `GET /academics/schools/:schoolId/families/:familyId` — the family, its member children and their guardians. */
export const familyDetailResponseSchema = familyResponseSchema.extend({
  guardians: z.array(familyGuardianSummarySchema),
});
export type FamilyDetailResponseDto = z.infer<typeof familyDetailResponseSchema>;

// ============================================
// Membership
// ============================================

/**
 * One family-member link row. `studentName` is denormalized at link time
 * (display convenience for the family panel; the student record stays the
 * source of truth).
 */
export const familyMemberSchema = z.object({
  familyId: uuidSchema,
  studentId: uuidSchema,
  studentName: z.string(),
  relationshipNote: z.string().max(200).optional(),
  addedBy: z.string(),
  createdAt: isoDateSchema,
});

export type FamilyMemberDto = z.infer<typeof familyMemberSchema>;

/**
 * Request body for linking a student into a family
 * (`POST …/families/{familyId}/members`). The single-family invariant
 * (student already in another family → 409) is enforced service-side
 * via GSI2 pre-check + conditional put (FB-1.4).
 */
export const addFamilyMemberSchema = z.object({
  studentId: uuidSchema,
  relationshipNote: z.string().max(200).optional(),
});

export type AddFamilyMemberDto = z.infer<typeof addFamilyMemberSchema>;

// ============================================
// Student family view
// ============================================

/**
 * Response for `GET /academics/students/{studentId}/family` (FB-1.5).
 *
 * 200-with-null contract: an unlinked student is NOT a 404 — the endpoint
 * returns `{ family: null, siblings: [] }` so consumers (finance sibling
 * resolution, the student-profile panel) can treat "no family" as a normal
 * state, not an error. `siblings` excludes the subject student.
 */
export const studentFamilySiblingSchema = z.object({
  studentId: uuidSchema,
  studentName: z.string(),
  gradeLevel: z.string().optional(),
  /**
   * EPIC-FB FB-5.1 — the sibling's enrollment lifecycle status, projected
   * from the same batch-fetched student rows that supply `gradeLevel`.
   * Optional: absent when the student row was missing from the batch get
   * (or on pre-FB-5.1 academics builds). Finance's sibling-discount count
   * treats only `'active'` siblings as countable.
   */
  status: studentStatusSchema.optional(),
});

export type StudentFamilySiblingDto = z.infer<typeof studentFamilySiblingSchema>;

export const studentFamilyViewSchema = z.object({
  family: familyResponseSchema.nullable(),
  siblings: z.array(studentFamilySiblingSchema),
});

export type StudentFamilyViewDto = z.infer<typeof studentFamilyViewSchema>;

// ============================================================================
// ACAD-6.B03 (#1261.3) — family search
// ============================================================================

/** GET /academics/schools/:schoolId/families/search?q=&limit=&cursor= */
export const familySearchQuerySchema = z.object({
  /** A guardian phone (digits only, any format), a guardian or child name, a student number or a family name. */
  q: z.string().trim().min(2).max(100),
  limit: z.coerce.number().int().min(1).max(50).optional(),
  cursor: z.string().optional(),
});
export type FamilySearchQueryDto = z.infer<typeof familySearchQuerySchema>;

export const FAMILY_SEARCH_MATCHES = ['guardian_phone', 'guardian_name', 'child_name', 'student_number', 'family_name'] as const;
export type FamilySearchMatch = (typeof FAMILY_SEARCH_MATCHES)[number];

/**
 * One household: a family group with every child in it, or a matched child
 * who is in no family (`family: null`). Guardians are gathered across the
 * children as the guardian directory gathers them, contact masked by role.
 */
export const familyChildSchema = z.object({
  studentId: z.string(),
  firstName: z.string(),
  lastName: z.string(),
  studentNumber: z.string().optional(),
  gradeLevel: z.string().optional(),
  status: z.string(),
});
export type FamilyChildDto = z.infer<typeof familyChildSchema>;

export const familySearchItemSchema = z.object({
  family: familyResponseSchema.nullable(),
  children: z.array(familyChildSchema),
  guardians: z.array(guardianDirectoryItemSchema),
  matchedOn: z.array(z.enum(FAMILY_SEARCH_MATCHES)),
});
export type FamilySearchItemDto = z.infer<typeof familySearchItemSchema>;

/**
 * W1C-2.7 (#1556) — `GET /academics/schools/:schoolId/families`. With
 * `?include=members` each family carries its children and guardians, built
 * as the family search builds them; without it they are absent.
 */
export const FAMILY_LIST_INCLUDES = ['members'] as const;
export type FamilyListInclude = (typeof FAMILY_LIST_INCLUDES)[number];

export const familyListItemSchema = familyResponseSchema.extend({
  children: z.array(familyChildSchema).optional(),
  guardians: z.array(guardianDirectoryItemSchema).optional(),
  /** NET-2 (#752) — with `?includeMembers=true`, the family's member student ids. */
  memberStudentIds: z.array(z.string()).optional(),
});
export type FamilyListItemDto = z.infer<typeof familyListItemSchema>;

export const familyListResponseSchema = z.object({
  items: z.array(familyListItemSchema),
  lastEvaluatedKey: z.string().optional(),
  hasMore: z.boolean(),
});
export type FamilyListResponseDto = z.infer<typeof familyListResponseSchema>;

export const familySearchPageSchema = z.object({
  items: z.array(familySearchItemSchema),
  lastEvaluatedKey: z.string().optional(),
  hasMore: z.boolean(),
  total: z.number().int().min(0),
});
export type FamilySearchPageDto = z.infer<typeof familySearchPageSchema>;

// ============================================================================
// ACAD-6.B05 (#1261.5) — dismissed sibling suggestions
// ============================================================================

export const SIBLING_DISMISSAL_MAX_STUDENTS = 10;

/** POST /academics/schools/:schoolId/sibling-dismissals — "not a family" for these students. */
export const createSiblingDismissalSchema = z.object({
  studentIds: z.array(uuidSchema).min(2).max(SIBLING_DISMISSAL_MAX_STUDENTS),
});
export type CreateSiblingDismissalDto = z.infer<typeof createSiblingDismissalSchema>;

export const siblingDismissalResponseSchema = z.object({
  /** The sorted student ids joined by commas: the suggestion key the Families tab uses. */
  key: z.string(),
  studentIds: z.array(z.string()),
  dismissedBy: z.string(),
  dismissedAt: z.string(),
});
export type SiblingDismissalResponseDto = z.infer<typeof siblingDismissalResponseSchema>;

export const siblingDismissalListSchema = z.object({
  items: z.array(siblingDismissalResponseSchema),
  total: z.number().int().min(0),
});
export type SiblingDismissalListDto = z.infer<typeof siblingDismissalListSchema>;
