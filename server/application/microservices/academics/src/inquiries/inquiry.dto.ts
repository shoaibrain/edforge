import { createZodDto } from 'nestjs-zod';
import {
  addInquiryActivitySchema,
  admitInquirySchema,
  createInquirySchema,
  inquiryListQuerySchema,
  inquirySchoolQuerySchema,
  updateInquirySchema,
} from '@aibrains/shared-types';

export class InquirySchoolQueryDto extends createZodDto(inquirySchoolQuerySchema) {}
export class InquiryListQueryDto extends createZodDto(inquiryListQuerySchema) {}
export class CreateInquiryDto extends createZodDto(createInquirySchema) {}
export class UpdateInquiryDto extends createZodDto(updateInquirySchema) {}
export class AddActivityDto extends createZodDto(addInquiryActivitySchema) {}
export class AdmitInquiryDto extends createZodDto(admitInquirySchema) {}
