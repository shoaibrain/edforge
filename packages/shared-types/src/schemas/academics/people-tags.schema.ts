/**
 * Tags and saved groups (#1948) — a school's own labels on students
 * ("Boarder", "Bus 3", "Scholarship") and named sets of students, used by
 * filters, fee targeting and messages. Tags are school data, not code: no
 * archetype or country branches.
 *
 * A group is either a static list of students or a saved rule that is
 * resolved on every read, so it is never stale.
 */

import { z } from 'zod';
import { uuidSchema, dateSchema } from '../common';
import { studentStatusSchema } from './student.schema';

export const PEOPLE_TAG_MAX_PER_SCHOOL = 200;
export const PEOPLE_GROUP_MAX_PER_SCHOOL = 200;
export const PEOPLE_GROUP_MAX_STATIC_MEMBERS = 2000;
export const PEOPLE_TAG_BULK_MAX = 500;
export const PEOPLE_GROUP_PREVIEW_SAMPLE = 20;

/** Who a tag can be put on: a student, a guardian (an academics Contact) or a staff member. Saved groups hold students only. */
export const taggedPersonTypeSchema = z.enum(['student', 'guardian', 'staff']);
export type TaggedPersonType = z.infer<typeof taggedPersonTypeSchema>;

export const peopleTagStatusSchema = z.enum(['active', 'archived']);
export type PeopleTagStatus = z.infer<typeof peopleTagStatusSchema>;

const tagName = z.string().trim().min(1).max(60);
const tagColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'color must be #RRGGBB');

/** POST /academics/schools/:schoolId/tags */
export const createPeopleTagSchema = z.object({
  name: tagName,
  color: tagColor.optional(),
  category: z.string().trim().min(1).max(40).optional(),
  description: z.string().trim().max(300).optional(),
  /** Welfare or other sensitive tags: only school leaders and counselors see them. */
  sensitive: z.boolean().optional(),
});
export type CreatePeopleTagDto = z.infer<typeof createPeopleTagSchema>;

/** PATCH /academics/schools/:schoolId/tags/:tagId */
export const updatePeopleTagSchema = z.object({
  name: tagName.optional(),
  color: tagColor.nullable().optional(),
  category: z.string().trim().min(1).max(40).nullable().optional(),
  description: z.string().trim().max(300).nullable().optional(),
  sensitive: z.boolean().optional(),
  status: peopleTagStatusSchema.optional(),
  expectedVersion: z.number().int().min(1).optional(),
});
export type UpdatePeopleTagDto = z.infer<typeof updatePeopleTagSchema>;

export const peopleTagResponseSchema = z.object({
  tagId: z.string(),
  schoolId: z.string(),
  name: z.string(),
  color: z.string().optional(),
  category: z.string().optional(),
  description: z.string().optional(),
  sensitive: z.boolean(),
  status: peopleTagStatusSchema,
  /** People holding the tag now or later (assignments, not counting ended ones). */
  memberCount: z.number().int().min(0),
  createdAt: z.string(),
  createdBy: z.string(),
  updatedAt: z.string(),
  version: z.number().int(),
});
export type PeopleTagResponseDto = z.infer<typeof peopleTagResponseSchema>;

export const peopleTagListSchema = z.object({
  items: z.array(peopleTagResponseSchema),
  total: z.number().int().min(0),
});
export type PeopleTagListDto = z.infer<typeof peopleTagListSchema>;

/**
 * POST /academics/schools/:schoolId/tags/:tagId/members — add and remove in
 * one call. `dryRun` returns the counts without writing. Adding a person who
 * already holds the tag, or removing one who does not, is a no-op, so a retry
 * is safe.
 */
export const updatePeopleTagMembersSchema = z
  .object({
    personType: taggedPersonTypeSchema.default('student'),
    add: z.array(uuidSchema).max(PEOPLE_TAG_BULK_MAX).optional(),
    remove: z.array(uuidSchema).max(PEOPLE_TAG_BULK_MAX).optional(),
    /** Optional dates for added people: the tag applies from `startDate` through `endDate`. */
    startDate: dateSchema.optional(),
    endDate: dateSchema.optional(),
    dryRun: z.boolean().optional(),
  })
  .refine((v) => (v.add?.length ?? 0) + (v.remove?.length ?? 0) > 0, { message: 'add or remove at least one person' })
  .refine((v) => !v.startDate || !v.endDate || v.startDate <= v.endDate, { message: 'startDate must not be after endDate' });
export type UpdatePeopleTagMembersDto = z.infer<typeof updatePeopleTagMembersSchema>;

export const peopleTagMembersResultSchema = z.object({
  dryRun: z.boolean(),
  added: z.number().int().min(0),
  removed: z.number().int().min(0),
  /** In `add`, but already holding the tag. */
  unchanged: z.number().int().min(0),
  /** In `remove`, but not holding the tag. */
  notTagged: z.number().int().min(0),
  /** Not a student of this school (or not one the caller can see). */
  notFound: z.array(z.string()),
});
export type PeopleTagMembersResultDto = z.infer<typeof peopleTagMembersResultSchema>;

export const peopleTagMemberSchema = z.object({
  personType: taggedPersonTypeSchema,
  personId: z.string(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  assignedAt: z.string(),
  assignedBy: z.string(),
});
export type PeopleTagMemberDto = z.infer<typeof peopleTagMemberSchema>;

export const peopleTagMemberListSchema = z.object({
  items: z.array(peopleTagMemberSchema),
  total: z.number().int().min(0),
});
export type PeopleTagMemberListDto = z.infer<typeof peopleTagMemberListSchema>;

/** GET /academics/schools/:schoolId/students/:studentId/tags and /people/:personType/:personId/tags */
export const studentTagListSchema = z.object({
  items: z.array(
    z.object({
      tagId: z.string(),
      name: z.string(),
      color: z.string().optional(),
      category: z.string().optional(),
      sensitive: z.boolean(),
      startDate: z.string().optional(),
      endDate: z.string().optional(),
    }),
  ),
});
export type StudentTagListDto = z.infer<typeof studentTagListSchema>;

// ============================================================================
// Saved groups
// ============================================================================

const idList = (max: number) => z.array(z.string().trim().min(1).max(64)).min(1).max(max);

/**
 * A saved rule. Every criterion given must hold (AND); within a list any value
 * matches (OR). `statuses` defaults to active students.
 */
export const peopleGroupRuleSchema = z
  .object({
    gradeLevels: idList(30).optional(),
    statuses: z.array(studentStatusSchema).min(1).optional(),
    residency: z.enum(['day_scholar', 'boarder']).optional(),
    transportRouteIds: idList(50).optional(),
    /** Students in any of these classrooms (active roster rows). */
    sectionIds: z.array(uuidSchema).min(1).max(50).optional(),
    tagsAll: z.array(uuidSchema).min(1).max(10).optional(),
    tagsAny: z.array(uuidSchema).min(1).max(10).optional(),
    tagsNone: z.array(uuidSchema).min(1).max(10).optional(),
  })
  .strict()
  .refine(
    (r) => !!(r.gradeLevels || r.residency || r.transportRouteIds || r.sectionIds || r.tagsAll || r.tagsAny || r.tagsNone),
    { message: 'a rule needs at least one criterion besides statuses' },
  );
export type PeopleGroupRule = z.infer<typeof peopleGroupRuleSchema>;

const groupName = z.string().trim().min(1).max(80);
const groupDescription = z.string().trim().max(300);

/** POST /academics/schools/:schoolId/groups — `memberIds` for a static group, `rule` for a rule group. */
export const createPeopleGroupSchema = z
  .object({
    kind: z.enum(['static', 'rule']),
    name: groupName,
    description: groupDescription.optional(),
    memberIds: z.array(uuidSchema).max(PEOPLE_GROUP_MAX_STATIC_MEMBERS).optional(),
    rule: peopleGroupRuleSchema.optional(),
  })
  .refine((g) => (g.kind === 'static' ? !!g.memberIds && !g.rule : !!g.rule && !g.memberIds), {
    message: 'a static group takes memberIds, a rule group takes rule',
  });
export type CreatePeopleGroupDto = z.infer<typeof createPeopleGroupSchema>;

/** PATCH /academics/schools/:schoolId/groups/:groupId — `memberIds` for static groups, `rule` for rule groups. */
export const updatePeopleGroupSchema = z.object({
  name: groupName.optional(),
  description: groupDescription.nullable().optional(),
  memberIds: z.array(uuidSchema).max(PEOPLE_GROUP_MAX_STATIC_MEMBERS).optional(),
  rule: peopleGroupRuleSchema.optional(),
  expectedVersion: z.number().int().min(1).optional(),
});
export type UpdatePeopleGroupDto = z.infer<typeof updatePeopleGroupSchema>;

/** POST /academics/schools/:schoolId/groups/preview — the live count for a rule before saving it. */
export const previewPeopleGroupSchema = z.object({
  rule: peopleGroupRuleSchema,
  asOf: dateSchema.optional(),
});
export type PreviewPeopleGroupDto = z.infer<typeof previewPeopleGroupSchema>;

export const peopleGroupKindSchema = z.enum(['static', 'rule']);
export type PeopleGroupKind = z.infer<typeof peopleGroupKindSchema>;

export const peopleGroupResponseSchema = z.object({
  groupId: z.string(),
  schoolId: z.string(),
  name: z.string(),
  description: z.string().optional(),
  kind: peopleGroupKindSchema,
  memberIds: z.array(z.string()).optional(),
  rule: peopleGroupRuleSchema.optional(),
  createdAt: z.string(),
  createdBy: z.string(),
  updatedAt: z.string(),
  version: z.number().int(),
});
export type PeopleGroupResponseDto = z.infer<typeof peopleGroupResponseSchema>;

export const peopleGroupListSchema = z.object({
  items: z.array(peopleGroupResponseSchema),
  total: z.number().int().min(0),
});
export type PeopleGroupListDto = z.infer<typeof peopleGroupListSchema>;

export const peopleGroupMemberSchema = z.object({
  studentId: z.string(),
  firstName: z.string(),
  lastName: z.string(),
  studentNumber: z.string().optional(),
  currentGradeLevel: z.string().optional(),
  status: studentStatusSchema,
});
export type PeopleGroupMemberDto = z.infer<typeof peopleGroupMemberSchema>;

/**
 * GET /academics/schools/:schoolId/groups/:groupId/members, and the preview.
 * Only people the caller may see are listed and counted.
 */
export const peopleGroupMembersSchema = z.object({
  asOf: z.string(),
  total: z.number().int().min(0),
  items: z.array(peopleGroupMemberSchema),
});
export type PeopleGroupMembersDto = z.infer<typeof peopleGroupMembersSchema>;
