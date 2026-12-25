import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { setHealthAlertSchema } from '@aibrains/shared-types';

export class SetHealthAlertDtoZ extends createZodDto(setHealthAlertSchema) {}
export class HealthAlertQueryDtoZ extends createZodDto(z.object({ studentId: z.string().uuid().optional() }).strict()) {}
