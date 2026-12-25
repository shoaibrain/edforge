import { createZodDto } from 'nestjs-zod';
import {
  collectorPhotoQuerySchema,
  collectorsSchoolQuerySchema,
  createCollectorPhotoUploadSchema,
  createCollectorSchema,
  createNeverHandToSchema,
  gateCollectorsQuerySchema,
} from '@aibrains/shared-types';

export class CollectorsSchoolQueryDto extends createZodDto(collectorsSchoolQuerySchema) {}
export class CollectorPhotoQueryDto extends createZodDto(collectorPhotoQuerySchema) {}
export class CreateCollectorDto extends createZodDto(createCollectorSchema) {}
export class CreateCollectorPhotoUploadDto extends createZodDto(createCollectorPhotoUploadSchema) {}
export class CreateNeverHandToDto extends createZodDto(createNeverHandToSchema) {}
export class GateCollectorsQueryDto extends createZodDto(gateCollectorsQuerySchema) {}
