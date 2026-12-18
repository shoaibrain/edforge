import { createZodDto } from 'nestjs-zod';
import {
  createDeviceSchema,
  deviceCredentialQuerySchema,
  deviceEventBatchSchema,
  deviceSchoolQuerySchema,
  punchQuerySchema,
  removeDeviceCredentialQuerySchema,
  rotateDeviceKeySchema,
  setDeviceCredentialSchema,
  updateDeviceSchema,
} from '@aibrains/shared-types';

export class DeviceSchoolQueryDto extends createZodDto(deviceSchoolQuerySchema) {}
export class CreateDeviceDto extends createZodDto(createDeviceSchema) {}
export class UpdateDeviceDto extends createZodDto(updateDeviceSchema) {}
export class RotateDeviceKeyDto extends createZodDto(rotateDeviceKeySchema) {}
export class CredentialQueryDto extends createZodDto(deviceCredentialQuerySchema) {}
export class SetCredentialDto extends createZodDto(setDeviceCredentialSchema) {}
export class DeviceEventBatchDto extends createZodDto(deviceEventBatchSchema) {}
export class PunchQueryDto extends createZodDto(punchQuerySchema) {}
export class RemoveCredentialQueryDto extends createZodDto(removeDeviceCredentialQuerySchema) {}
