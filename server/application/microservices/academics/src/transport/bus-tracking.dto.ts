import { createZodDto } from 'nestjs-zod';
import { boardingScansSchema, busSchoolQuerySchema, clearStandInSchema, grantBusConsentSchema, standInSchema, startTripSchema, stopTimesQuerySchema, paperOverrideSchema, transportSettingsSchema, tripLocationsSchema, tripStopEventsSchema } from '@aibrains/shared-types';

export class BusSchoolQueryDto extends createZodDto(busSchoolQuerySchema) {}
export class GrantBusConsentDto extends createZodDto(grantBusConsentSchema) {}
export class StartTripDto extends createZodDto(startTripSchema) {}
export class TripLocationsDto extends createZodDto(tripLocationsSchema) {}
export class BoardingScansDto extends createZodDto(boardingScansSchema) {}
export class TripStopEventsDto extends createZodDto(tripStopEventsSchema) {}
export class StopTimesQueryDto extends createZodDto(stopTimesQuerySchema) {}
export class StandInDto extends createZodDto(standInSchema) {}
export class ClearStandInQueryDto extends createZodDto(clearStandInSchema) {}
export class PaperOverrideDto extends createZodDto(paperOverrideSchema) {}
export class TransportSettingsDto extends createZodDto(transportSettingsSchema) {}
