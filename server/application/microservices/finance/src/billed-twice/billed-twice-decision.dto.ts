import { billedTwiceDecisionSchema } from '@aibrains/shared-types';
import { createZodDto } from 'nestjs-zod';

export class BilledTwiceDecisionDtoZ extends createZodDto(billedTwiceDecisionSchema) {}
