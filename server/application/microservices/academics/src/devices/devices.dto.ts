import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { CREDENTIAL_KINDS, MAPPED_KINDS } from './devices-rules';

const uuid = z.string().uuid();

export const deviceSchoolQuerySchema = z.object({ schoolId: uuid });

export const createDeviceSchema = z.object({
  schoolId: uuid,
  label: z.string().trim().min(1).max(60),
  /** Where it stands, e.g. "Main gate" or "Bus 2". */
  location: z.string().trim().min(1).max(80).optional(),
  /** The credential kinds it reads. */
  accepts: z.array(z.enum(CREDENTIAL_KINDS)).min(1).max(CREDENTIAL_KINDS.length),
}).strict();

export const updateDeviceSchema = z.object({
  schoolId: uuid,
  label: z.string().trim().min(1).max(60).optional(),
  location: z.string().trim().min(1).max(80).nullable().optional(),
  accepts: z.array(z.enum(CREDENTIAL_KINDS)).min(1).max(CREDENTIAL_KINDS.length).optional(),
  /** A retired device's events are refused; it can be made active again. */
  status: z.enum(['active', 'retired']).optional(),
  version: z.number().int().min(1),
}).strict();

export const rotateDeviceKeySchema = z.object({ schoolId: uuid, version: z.number().int().min(1) }).strict();

export const credentialQuerySchema = z.object({
  schoolId: uuid,
  personType: z.enum(['student', 'staff']),
  personId: uuid,
});

export const setCredentialSchema = z.object({
  schoolId: uuid,
  kind: z.enum(MAPPED_KINDS),
  /** A card UID or a terminal's enrolment number, never biometric data. */
  value: z.string().trim().min(1).max(80),
  personType: z.enum(['student', 'staff']),
  personId: uuid,
}).strict();

export const removeCredentialQuerySchema = z.object({
  schoolId: uuid,
  kind: z.enum(MAPPED_KINDS),
  value: z.string().trim().min(1).max(80),
});

export type CreateDeviceBody = z.infer<typeof createDeviceSchema>;
export type UpdateDeviceBody = z.infer<typeof updateDeviceSchema>;
export type SetCredentialBody = z.infer<typeof setCredentialSchema>;

export class DeviceSchoolQueryDto extends createZodDto(deviceSchoolQuerySchema) {}
export class CreateDeviceDto extends createZodDto(createDeviceSchema) {}
export class UpdateDeviceDto extends createZodDto(updateDeviceSchema) {}
export class RotateDeviceKeyDto extends createZodDto(rotateDeviceKeySchema) {}
export class CredentialQueryDto extends createZodDto(credentialQuerySchema) {}
export class SetCredentialDto extends createZodDto(setCredentialSchema) {}
export class RemoveCredentialQueryDto extends createZodDto(removeCredentialQuerySchema) {}
