import { Logger } from '@nestjs/common';
import { runtimeFlags } from './runtime-flags';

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
  acadTransferCertificateDues: 'academics',
  acadRollNumbers: 'academics',
  acadStandards: 'academics',
  acadSharedContacts: 'academics',
  acadStudentDocuments: 'academics',
  acadIssuedDocuments: 'academics',
  acadDocVerify: 'academics',
  acadPaperCheckCodes: 'academics',
  acadResultPapers: 'academics',
  acadIdCards: 'academics',
  acadAdmitCards: 'academics',
  acadExamPaperSetters: 'academics',
  acadSeatPlans: 'academics',
  acadExamRoutinePdf: 'academics',
  acadInvigilationRoster: 'academics',
  acadGuardianDocuments: 'academics',
  acadStudentMerge: 'academics',
  acadDuplicateDismiss: 'academics',
  acadTestRecords: 'academics',
  acadImportReturningMatch: 'academics',
  acadStaffMessages: 'academics',
  acadAbsenceTexts: 'academics',
  acadAbsenceAutoNotify: 'academics',
  acadSystemMessages: 'academics',
  acadBillingMessages: 'academics',
  acadMessagePrefs: 'academics',
  acadWhatsappQueue: 'academics',
  acadFeeReminders: 'academics',
  acadAbsenceQueueRoles: 'academics',
  acadConversations: 'academics',
  acadOfficeInbox: 'academics',
  /** A student may write to the school office (needs acadOfficeInbox; each school can turn it off). */
  acadStudentOfficeMessages: 'academics',
  acadInboxStudent: 'academics',
  acadConversationRecipients: 'academics',
  acadOfficeAssign: 'academics',
  acadMessageAttachments: 'academics',
  acadFirstMessageFiles: 'academics',
  acadImageThumbnails: 'academics',
  acadSmsWallet: 'academics',
  acadStudentLeave: 'academics',
  acadDayState: 'academics',
  acadConversationMute: 'academics',
  acadDiary: 'academics',
  acadRecordDocuments: 'academics',
  acadVehicleDocuments: 'academics',
  acadPaperExpiryWarnings: 'academics',
  acadNotices: 'academics',
  acadPushQuietHold: 'academics',
  acadNoticeReaders: 'academics',
  acadFormRemind: 'academics',
  acadPtm: 'academics',
  acadGuardianForms: 'academics',
  acadTeacherNotices: 'academics',
  acadResidential: 'academics',
  acadHostelFees: 'academics',
  acadRollCall: 'academics',
  acadDining: 'academics',
  acadWardens: 'academics',
  acadWardenDecides: 'academics',
  /** A bus whose paper on file has lapsed cannot start a trip. */
  acadVehiclePaperGate: 'academics',
  /** The student's own room and passes, and a family asking for a pass. */
  acadResidentialFamily: 'academics',
  /** Wardens and guardians are told when a boarder is not back; a pass names a listed collector. */
  acadResidentialLateBack: 'academics',
  /** A child on a trip who is not accounted for: the Missing case and its ladder. */
  acadTransportMissing: 'academics',
  acadResidenceRoomRules: 'academics',
  acadRollCallAlerts: 'academics',
  acadInquiries: 'academics',
  acadInquiryReminders: 'academics',
  acadInquiryPublicLink: 'academics',
  acadGuardianLinkGrant: 'academics',
  acadTransport: 'academics',
  acadTransportRules: 'academics',
  acadBusTracking: 'academics',
  acadTransportTripEvents: 'academics',
  acadTransportFees: 'academics',
  acadCollectors: 'academics',
  acadTransportStopTimes: 'academics',
  acadTransportRiderDays: 'academics',
  acadBusAides: 'academics',
  acadTransportHandovers: 'academics',
  acadTransportGateBoarding: 'academics',
  acadTransportPlanChanges: 'academics',
  acadTransportPush: 'academics',
  acadQrScan: 'academics',
  acadDevices: 'academics',
  acadLibrary: 'academics',
  acadExamSetupPreview: 'academics',
  acadRolloverSections: 'academics',
  /** `POST /academics/sections?mode=add-class`: a whole class in one save. */
  acadAddClass: 'academics',
  /** Class move and grade correction from the Classes "To fix" sheet. */
  acadClassFix: 'academics',
  acadRolloverOfferings: 'academics',
  acadApprovalsInbox: 'academics',
  acadStudentClassSection: 'academics',
  acadStudentListPhone: 'academics',
  acadHealthAlert: 'academics',
  acadStudentEntrySource: 'academics',
  acadClassroomMarksLeft: 'academics',
  acadPtmOwnTeachers: 'academics',
  acadLessonLog: 'academics',
  // Exams and classroom data lane (#2380)
  acadScoreSheets: 'academics',
  // A teacher shares a gradebook score with students and families before the term grade is final
  acadScoreSharing: 'academics',
  // Families, students and class teachers read published result cards
  acadResultsRead: 'academics',
  acadCoverOffers: 'academics',
  // Cover: assign at once, ask again, and tell the teacher asked (with acadCoverOffers)
  acadCoverAssign: 'academics',
  // Staff are told when their leave is approved or declined
  acadLeaveNotice: 'academics',
  // Lane 4 (exams and classroom data)
  // The term's attendance kept on a result card when it is published
  acadCardAttendance: 'academics',
  acadResultsSchedule: 'academics',
  acadClassroomStream: 'academics',
  acadLessonPlan: 'academics',
  acadIncidents: 'academics',
  acadHealthRoom: 'academics',
  acadCounselorFollowUps: 'academics',
  acadWatchList: 'academics',
  acadSchoolSearch: 'academics',
  acadClassTeacherRead: 'academics',
  acadClassDay: 'academics',
  acadAttendanceDaySheets: 'academics',
  acadFamilyHomeroomName: 'academics',
  acadFamilyDueWork: 'academics',
  acadFamilyCount: 'academics',
  acadAttendanceMarkerName: 'academics',
  acadGradeBandOverlap: 'identity',
  acadYearRollover: 'identity',
  acadSchoolPaper: 'identity',
  acadFirstYearAdminOnly: 'identity',
  acadAttendanceNudge: 'academics',
  acadStaffSelfLeave: 'identity',
  // #2696 — Leave sheets: reopen an answered staff request and name cover per period.
  acadStaffLeaveSheets: 'identity',
  acadLeaveSheetReads: 'academics',
  acadStaffCoverRead: 'identity',
  acadStaffAttendanceLeaveCheck: 'identity',
  acadCoarseActivity: 'identity',
  // #2398 — test tenants only (tag internal-*): invites and pushes go to the test sink instead.
  acadTestSinkEmail: 'identity',
  acadTestSinkPush: 'academics',
  acadCalendarEventDetail: 'identity',
  acadStaffNamesRead: 'identity',
  acadCalendarAddEvent: 'identity',
  acadCalendarStaffAdd: 'identity',
  acadCalendarFamilyVisibility: 'identity',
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

/** The SSM key that overrides `key` for one tenant, in the same service parameter. */
export function tenantFlagKey(key: AcademicFlag, tenantId: string): string {
  return `${key}@tenant:${tenantId}`;
}

/**
 * #2394 — the SSM key whose value lists test tenants (comma separated ids) for
 * which every academic flag in that service reads as `enforce`, so a test
 * school can exercise every screen. One key per service parameter keeps the
 * parameter small; `scripts/tenant/test-switches.ts` adds a tenant to it only
 * after proving the tenant is tagged `internal-*`.
 */
export const TEST_TENANTS_ALL_ON_KEY = 'acadAllOn@tenants';

/** Whether `tenantId` is listed, exactly, in the service's all-on key. */
export function listedAllOn(flags: Record<string, unknown>, tenantId: string): boolean {
  const raw = flags[TEST_TENANTS_ALL_ON_KEY];
  if (!tenantId || typeof raw !== 'string') return false;
  return raw.split(',').some((id) => id.trim() === tenantId);
}

/**
 * Switches the all-on list never turns on: anything that reaches a real
 * person outside the app (SMS, WhatsApp, texts, reminders to inquirers, a
 * public link), that cannot be undone (rollover, merging students), or whose
 * behaviour still waits for a ruling. A tenant's own `<flag>@tenant:<id>` key
 * can still turn one on.
 */
export const NEVER_ALL_ON: ReadonlySet<string> = new Set([
  // Alerts to people. Every system message goes through `acadSystemMessages`, except
  // roll-call alerts, which queue their own delivery.
  'acadSystemMessages',
  'acadRollCallAlerts',
  'acadTransportPush',
  'acadTransportHandovers',
  'acadSmsWallet',
  'acadWhatsappQueue',
  'acadAbsenceTexts',
  'acadInquiryReminders',
  'acadInquiryPublicLink',
  'acadYearRollover',
  'acadRolloverSections',
  'acadStudentMerge',
  'acadStaffMessages',
  // Off on test tenants too until their open rulings are made (a help call alerts nobody yet).
  'acadResidenceRoomRules',
  'acadTransportPlanChanges',
  'acadTransportTripEvents',
  'acadIncidents',
  'acadHealthRoom',
]);

const TEST_TAG = /^internal-[a-z0-9-]+$/;
const TAG_TTL_MS = 5 * 60_000;
let allOnTagReader: ((tenantId: string) => Promise<string | undefined>) | undefined;
const tagCache = new Map<string, { test: boolean; exp: number }>();

/**
 * The service's reader of a tenant's tag. Without one the all-on list is
 * ignored, so a service that cannot read tags never applies it.
 */
export function setAllOnTagReader(reader: ((tenantId: string) => Promise<string | undefined>) | undefined): void {
  allOnTagReader = reader;
  tagCache.clear();
}

/**
 * Whether the all-on list turns `key` on for `tenantId`: listed, not in
 * NEVER_ALL_ON, and the tenant's tag read now as `internal-*`. A production
 * or untagged tenant listed by mistake reads nothing from the list; a failed
 * tag read reads nothing either (not cached).
 */
export async function allOnApplies(flags: Record<string, unknown>, tenantId: string, key: string): Promise<boolean> {
  if (NEVER_ALL_ON.has(key) || !listedAllOn(flags, tenantId) || !allOnTagReader) return false;
  const now = Date.now();
  const cached = tagCache.get(tenantId);
  if (cached && cached.exp > now) return cached.test;
  let tag: string | undefined;
  try {
    tag = await allOnTagReader(tenantId);
  } catch {
    return false;
  }
  const test = typeof tag === 'string' && TEST_TAG.test(tag);
  tagCache.set(tenantId, { test, exp: now + TAG_TTL_MS });
  return test;
}

/**
 * The flag's mode for the tenant, with `on` read as `enforce`. A tenant key
 * wins over the global key, so the runbook can switch a flag on for the test
 * tenant first; next, a test tenant listed in `TEST_TENANTS_ALL_ON_KEY` reads
 * `enforce`. Both are read from one snapshot: `flag()` answers `off` for a
 * missing key, which would hide a global `on`. Pass the tenant from the
 * verified token or the job item, never the `x-tenant-id` header; `''` reads
 * the global value only.
 */
export async function academicFlag(key: AcademicFlag, tenantId: string): Promise<AcademicFlagMode> {
  const flags = await runtimeFlags().forService(ACADEMIC_FLAGS[key]);
  if (tenantId) {
    const tenantKey = tenantFlagKey(key, tenantId);
    const tenantValue = flags[tenantKey];
    if (typeof tenantValue === 'string' && tenantValue) return normaliseAcademicFlagMode(tenantKey, tenantValue);
    if (await allOnApplies(flags, tenantId, key)) return 'enforce';
  }
  const value = flags[key];
  return normaliseAcademicFlagMode(key, typeof value === 'string' ? value : undefined);
}

/** Whether the flag is at its full behaviour (`on` or `enforce`) for the tenant. */
export async function academicFlagOn(key: AcademicFlag, tenantId: string): Promise<boolean> {
  return (await academicFlag(key, tenantId)) === 'enforce';
}

/**
 * #1848 — guardians reading their own child's documents works today, so it is
 * a kill switch: on unless `acadGuardianDocuments` is `off`/`false` for the
 * tenant or globally. Unset reads as on, so deploying changes nothing.
 */
export async function guardianDocumentsEnabled(tenantId: string): Promise<boolean> {
  const flags = await runtimeFlags().forService(ACADEMIC_FLAGS.acadGuardianDocuments);
  const tenantValue = tenantId ? flags[tenantFlagKey('acadGuardianDocuments', tenantId)] : undefined;
  const raw = typeof tenantValue === 'string' && tenantValue ? tenantValue : flags.acadGuardianDocuments;
  return !(raw === 'off' || raw === 'false');
}

/**
 * #1625 — Ed-Fi contacts (the contacts routes and the guardian dual-write) are
 * on unless switched off: `ACAD_SHARED_CONTACTS_ENABLED=false` in the
 * environment, or `acadSharedContacts` set to `off`/`false` for the tenant or
 * globally. Unset reads as on, matching `FAMILY_GROUPS_ENABLED`.
 */
export async function sharedContactsEnabled(tenantId: string): Promise<boolean> {
  if (process.env.ACAD_SHARED_CONTACTS_ENABLED === 'false') return false;
  const flags = await runtimeFlags().forService(ACADEMIC_FLAGS.acadSharedContacts);
  const tenantValue = tenantId ? flags[tenantFlagKey('acadSharedContacts', tenantId)] : undefined;
  const raw = typeof tenantValue === 'string' && tenantValue ? tenantValue : flags.acadSharedContacts;
  return !(raw === 'off' || raw === 'false');
}
