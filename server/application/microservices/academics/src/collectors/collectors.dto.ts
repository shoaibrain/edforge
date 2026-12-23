import { createZodDto } from 'nestjs-zod';
import { collectorsSchoolQuerySchema, createCollectorSchema, createNeverHandToSchema } from '@aibrains/shared-types';

export class CollectorsSchoolQueryDto extends createZodDto(collectorsSchoolQuerySchema) {}
export class CreateCollectorDto extends createZodDto(createCollectorSchema) {}
export class CreateNeverHandToDto extends createZodDto(createNeverHandToSchema) {}
