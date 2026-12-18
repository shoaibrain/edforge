import { createZodDto } from 'nestjs-zod';
import { boardingScansSchema, busSchoolQuerySchema, grantBusConsentSchema, startTripSchema, tripLocationsSchema } from '@aibrains/shared-types';

export class BusSchoolQueryDto extends createZodDto(busSchoolQuerySchema) {}
export class GrantBusConsentDto extends createZodDto(grantBusConsentSchema) {}
export class StartTripDto extends createZodDto(startTripSchema) {}
export class TripLocationsDto extends createZodDto(tripLocationsSchema) {}
export class BoardingScansDto extends createZodDto(boardingScansSchema) {}
