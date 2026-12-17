import { z } from 'zod';
import { createZodDto } from 'nestjs-zod';
import { admissionSchema } from '@aibrains/shared-types';
import { ACTIVITY_KINDS, INQUIRY_SOURCES, INQUIRY_STAGES } from './inquiry-rules';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
const manualStages = INQUIRY_STAGES.filter((s) => s !== 'admitted') as [string, ...string[]];

const childSchema = z.object({
  givenName: z.string().trim().min(1).max(80),
  familyName: z.string().trim().min(1).max(80),
  dateOfBirth: isoDate.optional(),
  gender: z.enum(['male', 'female', 'other']).optional(),
}).strict();

const guardianSchema = z.object({
  name: z.string().trim().min(1).max(120),
  phone: z.string().trim().min(6).max(24),
  email: z.string().email().max(200).optional(),
  relation: z.string().trim().min(1).max(40).optional(),
}).strict();

export const inquirySchoolQuerySchema = z.object({ schoolId: z.string().uuid() }).strict();

export const inquiryListQuerySchema = z.object({
  schoolId: z.string().uuid(),
  stage: z.enum(INQUIRY_STAGES).optional(),
  /** `due` lists open inquiries whose follow-up date is today or earlier on the school's calendar. */
  due: z.literal('true').optional(),
  assignedStaffId: z.string().uuid().optional(),
}).strict();

export const createInquirySchema = z.object({
  schoolId: z.string().uuid(),
  child: childSchema,
  gradeSought: z.string().trim().min(1).max(20),
  academicYearId: z.string().uuid().optional(),
  guardian: guardianSchema,
  source: z.enum(INQUIRY_SOURCES),
  note: z.string().trim().min(1).max(1000).optional(),
  nextFollowUpOn: isoDate.optional(),
  assignedStaffId: z.string().uuid().optional(),
  /** Record it although an open inquiry for the same child exists. */
  confirmNew: z.boolean().optional(),
}).strict();

export const updateInquirySchema = z.object({
  child: childSchema.optional(),
  gradeSought: z.string().trim().min(1).max(20).optional(),
  academicYearId: z.string().uuid().nullable().optional(),
  guardian: guardianSchema.optional(),
  source: z.enum(INQUIRY_SOURCES).optional(),
  stage: z.enum(manualStages).optional(),
  lostReason: z.string().trim().min(1).max(300).optional(),
  nextFollowUpOn: isoDate.nullable().optional(),
  assignedStaffId: z.string().uuid().nullable().optional(),
  version: z.number().int().min(1),
}).strict().refine((b) => b.stage !== 'lost' || !!b.lostReason, { message: 'Say why the lead was lost', path: ['lostReason'] })
  .refine((b) => !b.lostReason || b.stage === 'lost', { message: 'lostReason goes with stage lost', path: ['lostReason'] });

export const addActivitySchema = z.object({
  kind: z.enum(ACTIVITY_KINDS),
  note: z.string().trim().min(1).max(1000),
  occurredOn: isoDate.optional(),
  /** Set (or with null, clear) the next follow-up date in the same write. */
  nextFollowUpOn: isoDate.nullable().optional(),
}).strict();

export const admitInquirySchema = z.object({
  academicYearId: z.string().uuid(),
  /** The one-call admission body (#1259); its requestId is the inquiry id, so a retry admits once. */
  admission: admissionSchema,
}).strict();

export type CreateInquiryBody = z.infer<typeof createInquirySchema>;
export type UpdateInquiryBody = z.infer<typeof updateInquirySchema>;
export type AddActivityBody = z.infer<typeof addActivitySchema>;
export type AdmitInquiryBody = z.infer<typeof admitInquirySchema>;
export type InquiryListQuery = z.infer<typeof inquiryListQuerySchema>;

export class InquirySchoolQueryDto extends createZodDto(inquirySchoolQuerySchema) {}
export class InquiryListQueryDto extends createZodDto(inquiryListQuerySchema) {}
export class CreateInquiryDto extends createZodDto(createInquirySchema) {}
export class UpdateInquiryDto extends createZodDto(updateInquirySchema) {}
export class AddActivityDto extends createZodDto(addActivitySchema) {}
export class AdmitInquiryDto extends createZodDto(admitInquirySchema) {}
