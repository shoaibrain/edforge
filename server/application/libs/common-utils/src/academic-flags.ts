import { Logger } from '@nestjs/common';
import { flag } from './runtime-flags';

/**
 * Every Academics Core flag and the service whose SSM parameter carries it.
 *
 * The rollout runbook flips each flag off → warn → on, so `on` and `enforce`
 * both mean the full behaviour for every flag here, whether it is a refusal
 * (warn counts, enforce refuses) or a feature switch. Core flags keep reading
 * through `flag()` unchanged.
 */
export const ACADEMIC_FLAGS = {
  acadStrictDtos: 'academics',
  acadSectionClosedLock: 'academics',
  acadTermCourseLock: 'academics',
  acadSectionWriteScope: 'academics',
  acadSectionStaffWrite: 'academics',
  acadCourseRules: 'academics',
  acadCourseArchive: 'academics',
  acadSectionRules: 'academics',
  acadEnrollGradeCheck: 'academics',
  acadEnrollRosterChecks: 'academics',
  acadExamScoreEnrollment: 'academics',
  acadStandardIds: 'academics',
  acadExitReasonCatalog: 'academics',
  acadImportRepeatedRows: 'academics',
  acadRederiveLetters: 'academics',
  acadPrePrimaryUnjudged: 'academics',
  acadAuditCoverage: 'academics',
  acadRegisterSections: 'academics',
  acadClassworkAttachments: 'academics',
  acadClassworkSchedule: 'academics',
  acadTransferCertificate: 'academics',
  acadRollNumbers: 'academics',
  acadStandards: 'academics',
  acadSharedContacts: 'academics',
  acadStudentDocuments: 'academics',
  acadStudentMerge: 'academics',
  acadTestRecords: 'academics',
  acadImportReturningMatch: 'academics',
  acadStaffMessages: 'academics',
  acadAbsenceTexts: 'academics',
  acadGradeBandOverlap: 'identity',
} as const;

export type AcademicFlag = keyof typeof ACADEMIC_FLAGS;
export type AcademicFlagMode = 'off' | 'warn' | 'enforce';

const logger = new Logger('AcademicFlags');
const reported = new Set<string>();

export function normaliseAcademicFlagMode(key: string, raw: string | undefined): AcademicFlagMode {
  if (raw === 'on' || raw === 'enforce') return 'enforce';
  if (raw === 'warn') return 'warn';
  if (raw && raw !== 'off' && !reported.has(`${key}=${raw}`)) {
    reported.add(`${key}=${raw}`);
    logger.warn(`academic flag ${key} has the unknown value "${raw}"; it reads as off (use off, warn, on or enforce)`);
  }
  return 'off';
}

/** The flag's mode, with `on` read as `enforce`. */
export async function academicFlag(key: AcademicFlag): Promise<AcademicFlagMode> {
  return normaliseAcademicFlagMode(key, await flag(ACADEMIC_FLAGS[key], key));
}

/** Whether the flag is at its full behaviour (`on` or `enforce`). */
export async function academicFlagOn(key: AcademicFlag): Promise<boolean> {
  return (await academicFlag(key)) === 'enforce';
}
