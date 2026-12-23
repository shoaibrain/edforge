import { createZodDto } from 'nestjs-zod';
import { boardingScansSchema, busSchoolQuerySchema, grantBusConsentSchema, startTripSchema, stopTimesQuerySchema, tripLocationsSchema, tripStopEventsSchema } from '@aibrains/shared-types';

export class BusSchoolQueryDto extends createZodDto(busSchoolQuerySchema) {}
export class GrantBusConsentDto extends createZodDto(grantBusConsentSchema) {}
export class StartTripDto extends createZodDto(startTripSchema) {}
export class TripLocationsDto extends createZodDto(tripLocationsSchema) {}
export class BoardingScansDto extends createZodDto(boardingScansSchema) {}
export class TripStopEventsDto extends createZodDto(tripStopEventsSchema) {}
export class StopTimesQueryDto extends createZodDto(stopTimesQuerySchema) {}
