import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { examPatternKeySchema } from '@aibrains/shared-types';

const uuid = z.string().uuid();

export const examSetupSchoolQuerySchema = z.object({ schoolId: uuid }).strict();

const componentSchema = z.object({
  code: z.string().trim().min(1).max(20),
  label: z.string().trim().min(1).max(40),
  fullMarks: z.number().int().min(1).max(1000),
}).strict();

export const examSetupPreviewSchema = z.object({
  schoolId: uuid,
  academicYearId: uuid,
  examType: examPatternKeySchema,
  gradeLevels: z.array(z.string().trim().min(1).max(8)).min(1).max(20),
  presetId: z.string().trim().min(1).max(40).optional(),
  maxMarks: z.number().int().min(1).max(1000).optional(),
  passingMarks: z.number().int().min(0).max(1000).optional(),
  components: z.array(componentSchema).min(1).max(6).optional(),
  courseIds: z.array(uuid).max(200).optional(),
}).strict().superRefine((d, ctx) => {
  if (d.components && d.maxMarks === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['maxMarks'], message: 'maxMarks is required with components' });
  }
  if (d.components && d.maxMarks !== undefined && d.components.reduce((n, c) => n + c.fullMarks, 0) !== d.maxMarks) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['components'], message: 'component fullMarks must sum to maxMarks' });
  }
  if (d.passingMarks !== undefined && d.maxMarks !== undefined && d.passingMarks > d.maxMarks) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['passingMarks'], message: 'passingMarks must not exceed maxMarks' });
  }
  if (d.components && new Set(d.components.map((c) => c.code.toUpperCase())).size !== d.components.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['components'], message: 'component codes must be unique' });
  }
});

export class ExamSetupSchoolQueryDto extends createZodDto(examSetupSchoolQuerySchema) {}
export class ExamSetupPreviewDto extends createZodDto(examSetupPreviewSchema) {}
