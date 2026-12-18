import { createZodDto } from 'nestjs-zod';
import {
  librarySchoolQuerySchema,
  libraryTitleQuerySchema,
  libraryLoansQuerySchema,
  libraryFinesQuerySchema,
  librarySettingsSchema,
  createLibraryTitleSchema,
  updateLibraryTitleSchema,
  addLibraryCopySchema,
  setLibraryCopyStatusSchema,
  issueLibraryLoanSchema,
  returnLibraryLoanSchema,
  waiveLibraryFineSchema,
  billLibraryFineSchema,
} from '@aibrains/shared-types';

export class LibrarySchoolQueryDto extends createZodDto(librarySchoolQuerySchema) {}
export class LibraryTitleQueryDto extends createZodDto(libraryTitleQuerySchema) {}
export class LibraryLoansQueryDto extends createZodDto(libraryLoansQuerySchema) {}
export class LibraryFinesQueryDto extends createZodDto(libraryFinesQuerySchema) {}
export class LibrarySettingsDto extends createZodDto(librarySettingsSchema) {}
export class CreateLibraryTitleDto extends createZodDto(createLibraryTitleSchema) {}
export class UpdateLibraryTitleDto extends createZodDto(updateLibraryTitleSchema) {}
export class AddLibraryCopyDto extends createZodDto(addLibraryCopySchema) {}
export class SetLibraryCopyStatusDto extends createZodDto(setLibraryCopyStatusSchema) {}
export class IssueLibraryLoanDto extends createZodDto(issueLibraryLoanSchema) {}
export class ReturnLibraryLoanDto extends createZodDto(returnLibraryLoanSchema) {}
export class WaiveLibraryFineDto extends createZodDto(waiveLibraryFineSchema) {}
export class BillLibraryFineDto extends createZodDto(billLibraryFineSchema) {}
