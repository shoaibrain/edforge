import { createZodDto } from 'nestjs-zod';
import { reportRolloverStepSchema, startRolloverRunSchema, undoRolloverRunSchema } from '@aibrains/shared-types';

export class StartRolloverRunDtoZ extends createZodDto(startRolloverRunSchema) {}
export class ReportRolloverStepDtoZ extends createZodDto(reportRolloverStepSchema) {}
export class UndoRolloverRunDtoZ extends createZodDto(undoRolloverRunSchema) {}
