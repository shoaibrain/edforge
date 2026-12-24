import { createZodDto } from 'nestjs-zod';
import {
  assignTransportSchema,
  createRouteSchema,
  createVehicleSchema,
  transportRidersQuerySchema,
  transportSchoolQuerySchema,
  updateRouteSchema,
  updateVehicleSchema,
} from '@aibrains/shared-types';

export class TransportSchoolQueryDto extends createZodDto(transportSchoolQuerySchema) {}
export class TransportRidersQueryDto extends createZodDto(transportRidersQuerySchema) {}
export class CreateVehicleDto extends createZodDto(createVehicleSchema) {}
export class UpdateVehicleDto extends createZodDto(updateVehicleSchema) {}
export class CreateRouteDto extends createZodDto(createRouteSchema) {}
export class UpdateRouteDto extends createZodDto(updateRouteSchema) {}
export class AssignTransportDto extends createZodDto(assignTransportSchema) {}
