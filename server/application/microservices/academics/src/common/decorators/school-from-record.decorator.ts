import { SetMetadata } from '@nestjs/common';

export const SCHOOL_FROM_RECORD_KEY = 'schoolFromRecord';

export type SchoolRecordKind = 'student' | 'examCourse' | 'resultCard';

/** A request that names no school is checked at the school of the record it addresses (not for TenantAdmin). */
export const SchoolFromRecord = (kind: SchoolRecordKind) => SetMetadata(SCHOOL_FROM_RECORD_KEY, kind);
