import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

const uuid = z.string().uuid();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM');

export const transportSchoolQuerySchema = z.object({ schoolId: uuid });

export const createVehicleSchema = z.object({
  schoolId: uuid,
  registrationNumber: z.string().min(2).max(30),
  label: z.string().trim().min(1).max(60),
  seats: z.number().int().min(1).max(120),
  driverStaffId: uuid.optional(),
}).strict();
export const updateVehicleSchema = z.object({
  label: z.string().trim().min(1).max(60).optional(),
  seats: z.number().int().min(1).max(120).optional(),
  driverStaffId: uuid.nullable().optional(),
  isActive: z.boolean().optional(),
  version: z.number().int().min(1),
}).strict();

export const routeStopSchema = z.object({
  stopId: z.string().regex(/^[a-z0-9-]{1,40}$/, 'lower-case letters, digits and dashes'),
  name: z.string().trim().min(1).max(80),
  pickupTime: clock.optional(),
  dropTime: clock.optional(),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
}).strict();

export const createRouteSchema = z.object({
  schoolId: uuid,
  name: z.string().trim().min(1).max(80),
  stops: z.array(routeStopSchema).min(1).max(60),
  vehicleId: uuid.optional(),
  driverStaffId: uuid.optional(),
  /** The finance fee structure (type `transport`) that charges riders of this route. */
  feeStructureId: uuid.optional(),
}).strict();
export const updateRouteSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  stops: z.array(routeStopSchema).min(1).max(60).optional(),
  vehicleId: uuid.nullable().optional(),
  driverStaffId: uuid.nullable().optional(),
  feeStructureId: uuid.nullable().optional(),
  isActive: z.boolean().optional(),
  version: z.number().int().min(1),
}).strict();

export const assignTransportSchema = z.object({
  schoolId: uuid,
  routeId: uuid,
  pickupStopId: z.string().min(1).max(40),
  /** Defaults to the pickup stop. */
  dropStopId: z.string().min(1).max(40).optional(),
  /** Defaults to the school's today. */
  startsOn: isoDate.optional(),
}).strict();

export type CreateVehicleBody = z.infer<typeof createVehicleSchema>;
export type UpdateVehicleBody = z.infer<typeof updateVehicleSchema>;
export type CreateRouteBody = z.infer<typeof createRouteSchema>;
export type UpdateRouteBody = z.infer<typeof updateRouteSchema>;
export type AssignTransportBody = z.infer<typeof assignTransportSchema>;

export class TransportSchoolQueryDto extends createZodDto(transportSchoolQuerySchema) {}
export class CreateVehicleDto extends createZodDto(createVehicleSchema) {}
export class UpdateVehicleDto extends createZodDto(updateVehicleSchema) {}
export class CreateRouteDto extends createZodDto(createRouteSchema) {}
export class UpdateRouteDto extends createZodDto(updateRouteSchema) {}
export class AssignTransportDto extends createZodDto(assignTransportSchema) {}
