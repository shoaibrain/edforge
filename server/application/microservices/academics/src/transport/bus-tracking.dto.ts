import { createZodDto } from 'nestjs-zod';
import { boardingScansSchema, busSchoolQuerySchema, clearStandInSchema, grantBusConsentSchema, standInSchema, startTripSchema, transportSettingsSchema, tripLocationsSchema } from '@aibrains/shared-types';

export class BusSchoolQueryDto extends createZodDto(busSchoolQuerySchema) {}
export class GrantBusConsentDto extends createZodDto(grantBusConsentSchema) {}
export class StartTripDto extends createZodDto(startTripSchema) {}
export class TripLocationsDto extends createZodDto(tripLocationsSchema) {}
export class BoardingScansDto extends createZodDto(boardingScansSchema) {}
export class StandInDto extends createZodDto(standInSchema) {}
export class ClearStandInQueryDto extends createZodDto(clearStandInSchema) {}
export class TransportSettingsDto extends createZodDto(transportSettingsSchema) {}
