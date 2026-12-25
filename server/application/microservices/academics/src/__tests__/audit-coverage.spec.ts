import * as fs from 'fs';
import { HealthAlertController } from '../health-alerts/health-alert.controller';
import { HealthAlertService } from '../health-alerts/health-alert.service';
import * as path from 'path';
import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import { GradesController } from '../grades/grades.controller';
import { GradesService } from '../grades/grades.service';
import { GradingPolicyController } from '../grades/grading-policy.controller';
import { GradingPolicyService } from '../grades/grading-policy.service';
import { SectionAttendanceController } from '../section-attendance/section-attendance.controller';
import { SectionAttendanceService } from '../section-attendance/section-attendance.service';
import { AttendanceController } from '../attendance/attendance.controller';
import { AttendanceService } from '../attendance/attendance.service';
import { SectionsController } from '../sections/sections.controller';
import { SectionEnrollmentService } from '../sections/section-enrollment.service';
import { SectionLifecycleService } from '../sections/section-lifecycle.service';
import { EnrollmentController } from '../enrollment/enrollment.controller';
import { EnrollmentService } from '../enrollment/enrollment.service';
import { AdmissionsController } from '../students/admissions.controller';
import { AdmissionsService } from '../students/admissions.service';
import { StudentsController } from '../students/students.controller';
import { StudentsService } from '../students/students.service';
import { StudentMergeService } from '../students/student-merge.service';
import { ApprovalsController } from '../approvals/approvals.controller';
import { ApprovalsNudgesService } from '../approvals/approvals-nudges.service';
import { IncidentsController } from '../incidents/incidents.controller';
import { IncidentsService } from '../incidents/incidents.service';

/**
 * ACAD-10.B01 (#1266.1) — every academic write on the audit list reaches the
 * ACAD-1.B13 writer (`AcademicAuditService`: commit, or the `acadAuditCoverage`
 * put / update / transact). A write route in these controllers is either on
 * the list or exempt with its reason, so a new write route fails here until
 * it is classified.
 *
 * Static by design: the controller handler must call the service method, and
 * that method (or a method of the same class it calls, at any depth) must call
 * the writer. The DynamoDB Local spec (academic-audit-coverage) proves the
 * writer's rows; this spec proves nothing on the list routes around it.
 */
type Class = { prototype: object; name: string };

interface Covered {
  controller: Class;
  handler: string;
  service: Class;
  method: string;
  file: string;
  actions: string[];
}

const SRC = path.join(__dirname, '..');
const covered: Covered[] = [
  // the nurse's health alert
  { controller: HealthAlertController, handler: 'set', service: HealthAlertService, method: 'set', file: 'health-alerts/health-alert.service.ts', actions: ['STUDENT_HEALTH_ALERT_SET', 'STUDENT_HEALTH_ALERT_REMOVED'] },
  // incidents (#2419): report, edit, note, close, tell the family, the family's acknowledgement
  { controller: IncidentsController, handler: 'create', service: IncidentsService, method: 'create', file: 'incidents/incidents.service.ts', actions: ['INCIDENT_REPORTED'] },
  { controller: IncidentsController, handler: 'update', service: IncidentsService, method: 'update', file: 'incidents/incidents.service.ts', actions: ['INCIDENT_EDITED'] },
  { controller: IncidentsController, handler: 'addNote', service: IncidentsService, method: 'addNote', file: 'incidents/incidents.service.ts', actions: ['INCIDENT_NOTE_ADDED', 'INCIDENT_CORRECTED'] },
  { controller: IncidentsController, handler: 'close', service: IncidentsService, method: 'close', file: 'incidents/incidents.service.ts', actions: ['INCIDENT_CLOSED'] },
  { controller: IncidentsController, handler: 'tellFamily', service: IncidentsService, method: 'tellFamily', file: 'incidents/incidents.service.ts', actions: ['INCIDENT_FAMILY_TOLD'] },
  { controller: IncidentsController, handler: 'acknowledge', service: IncidentsService, method: 'acknowledge', file: 'incidents/incidents.service.ts', actions: ['INCIDENT_FAMILY_ACKNOWLEDGED'] },
  // Today nudges (#1601)
  { controller: ApprovalsController, handler: 'nudge', service: ApprovalsNudgesService, method: 'nudgeMarks', file: 'approvals/approvals-nudges.service.ts', actions: ['TODAY_NUDGE_SENT'] },
  // grade records, finalize and unfinalize
  { controller: GradesController, handler: 'recordGrade', service: GradesService, method: 'recordAssignmentGrade', file: 'grades/grades.service.ts', actions: ['GRADE_RECORDED'] },
  { controller: GradesController, handler: 'recordBulkGrades', service: GradesService, method: 'recordBulkGrades', file: 'grades/grades.service.ts', actions: ['GRADE_RECORDED'] },
  { controller: GradesController, handler: 'finalizeGrade', service: GradesService, method: 'finalizeGrade', file: 'grades/grades.service.ts', actions: ['GRADE_FINALIZED'] },
  { controller: GradesController, handler: 'bulkFinalizeGrades', service: GradesService, method: 'bulkFinalizeGrades', file: 'grades/grades.service.ts', actions: ['GRADE_FINALIZED'] },
  { controller: GradesController, handler: 'bulkUnfinalizeGrades', service: GradesService, method: 'bulkUnfinalizeGrades', file: 'grades/grades.service.ts', actions: ['GRADE_UNFINALIZED'] },
  { controller: GradesController, handler: 'updateAssessment', service: GradesService, method: 'updateAssessment', file: 'grades/grades.service.ts', actions: [] },
  { controller: GradesController, handler: 'deleteAssessment', service: GradesService, method: 'deleteAssessment', file: 'grades/grades.service.ts', actions: [] },
  // section attendance writes and deletes
  { controller: SectionAttendanceController, handler: 'recordSectionAttendance', service: SectionAttendanceService, method: 'recordSectionAttendance', file: 'section-attendance/mark-event.ts', actions: ['SECTION_ATTENDANCE_RECORDED', 'SECTION_ATTENDANCE_UPDATED'] },
  { controller: SectionAttendanceController, handler: 'recordBulkSectionAttendance', service: SectionAttendanceService, method: 'recordBulkSectionAttendance', file: 'section-attendance/mark-event.ts', actions: ['SECTION_ATTENDANCE_RECORDED'] },
  { controller: SectionAttendanceController, handler: 'recordScans', service: SectionAttendanceService, method: 'recordScans', file: 'section-attendance/mark-event.ts', actions: ['SECTION_ATTENDANCE_RECORDED'] },
  { controller: SectionAttendanceController, handler: 'updateSectionAttendance', service: SectionAttendanceService, method: 'updateSectionAttendance', file: 'section-attendance/mark-event.ts', actions: ['SECTION_ATTENDANCE_UPDATED'] },
  { controller: SectionAttendanceController, handler: 'clearSectionAttendance', service: SectionAttendanceService, method: 'clearSectionAttendance', file: 'section-attendance/section-attendance.service.ts', actions: ['SECTION_ATTENDANCE_CLEARED'] },
  // #1660: the school-level resolution of a direct day (the direct edit itself stays 410)
  { controller: AttendanceController, handler: 'updateAttendance', service: AttendanceService, method: 'resolveSchoolDay', file: 'attendance/attendance.service.ts', actions: ['SCHOOL_ATTENDANCE_RESOLVED'] },
  // enrollment: enroll, drop, move, re-enroll, merge, and the exits
  { controller: SectionsController, handler: 'enrollStudent', service: SectionEnrollmentService, method: 'enrollStudent', file: 'sections/section-enrollment.service.ts', actions: ['SECTION_STUDENT_ENROLLED'] },
  { controller: SectionsController, handler: 'enrollStudents', service: SectionEnrollmentService, method: 'enrollStudents', file: 'sections/section-enrollment.service.ts', actions: ['SECTION_STUDENT_ENROLLED'] },
  { controller: SectionsController, handler: 'dropStudent', service: SectionEnrollmentService, method: 'dropStudent', file: 'sections/section-enrollment.service.ts', actions: ['SECTION_STUDENT_DROPPED'] },
  { controller: SectionsController, handler: 'moveStudent', service: SectionEnrollmentService, method: 'moveStudent', file: 'sections/section-enrollment.service.ts', actions: ['SECTION_STUDENT_MOVED'] },
  { controller: SectionsController, handler: 'correctBeginDate', service: SectionEnrollmentService, method: 'correctBeginDate', file: 'sections/section-enrollment.service.ts', actions: ['SECTION_STUDENT_BEGIN_DATE_CORRECTED'] },
  { controller: SectionsController, handler: 'setRollNumbers', service: SectionEnrollmentService, method: 'setRollNumbers', file: 'sections/section-enrollment.service.ts', actions: ['SECTION_ROLL_NUMBERS_SET'] },
  { controller: EnrollmentController, handler: 'createEnrollment', service: EnrollmentService, method: 'createEnrollment', file: 'enrollment/enrollment.service.ts', actions: ['STUDENT_ENROLLED'] },
  { controller: EnrollmentController, handler: 'reEnrollStudent', service: EnrollmentService, method: 'reEnrollStudent', file: 'enrollment/enrollment.service.ts', actions: ['STUDENT_REENROLLED'] },
  { controller: EnrollmentController, handler: 'withdrawStudent', service: EnrollmentService, method: 'withdrawStudent', file: 'enrollment/enrollment.service.ts', actions: ['STUDENT_WITHDRAWN'] },
  { controller: EnrollmentController, handler: 'transferStudent', service: EnrollmentService, method: 'transferStudent', file: 'enrollment/enrollment.service.ts', actions: ['STUDENT_TRANSFERRED_OUT'] },
  { controller: EnrollmentController, handler: 'markNoShow', service: EnrollmentService, method: 'markNoShow', file: 'enrollment/enrollment.service.ts', actions: ['STUDENT_NO_SHOW'] },
  { controller: AdmissionsController, handler: 'admit', service: AdmissionsService, method: 'admit', file: 'students/admissions.service.ts', actions: [] },
  { controller: StudentsController, handler: 'mergeStudents', service: StudentMergeService, method: 'merge', file: 'students/student-merge.service.ts', actions: ['STUDENT_MERGED'] },
  { controller: StudentsController, handler: 'dismissDuplicate', service: StudentsService, method: 'dismissDuplicate', file: 'students/students.service.ts', actions: ['STUDENT_DUPLICATE_DISMISSED'] },
  { controller: StudentsController, handler: 'setTestRecord', service: StudentsService, method: 'setTestRecord', file: 'students/students.service.ts', actions: ['STUDENT_TEST_RECORD_MARKED'] },
  // grading policy changes
  { controller: GradingPolicyController, handler: 'createGradingPolicy', service: GradingPolicyService, method: 'createGradingPolicy', file: 'grades/grading-policy.service.ts', actions: ['GRADING_POLICY_CREATED'] },
  { controller: GradingPolicyController, handler: 'updateGradingPolicy', service: GradingPolicyService, method: 'updateGradingPolicy', file: 'grades/grading-policy.service.ts', actions: ['GRADING_POLICY_UPDATED', 'GRADING_POLICY_DEACTIVATED'] },
  // classroom close and reopen
  { controller: SectionsController, handler: 'closeSection', service: SectionLifecycleService, method: 'close', file: 'sections/section-lifecycle.service.ts', actions: ['SECTION_CLOSED'] },
  { controller: SectionsController, handler: 'reopenSection', service: SectionLifecycleService, method: 'reopen', file: 'sections/section-lifecycle.service.ts', actions: ['SECTION_REOPENED'] },
];

/** Write routes in these controllers that are not on the #1266.1 list, each with its reason. */
const exempt: Record<string, string> = {
  'AttendanceController.getIemisAttendanceExport': 'a read with a POST body',
  'AttendanceController.recordAttendance': 'retired (#1660): answers 410, writes nothing',
  'AttendanceController.recordBulkAttendance': 'retired (#1660): answers 410, writes nothing',
  'SectionsController.createSection': 'classroom configuration, not on #1266.1 (follow-up)',
  'SectionsController.checkSection': 'a dry-run check; writes nothing',
  'SectionsController.updateSection': 'classroom configuration, not on #1266.1 (follow-up)',
  'SectionsController.deleteSection': 'classroom configuration, not on #1266.1 (follow-up)',
  'EnrollmentController.updateEnrollment': 'association field edits keep the record auditTrail; not on #1266.1 (follow-up)',
  'EnrollmentController.closeAcademicYearEnrollments': 'year-end close keeps the record auditTrail; not on #1266.1 (follow-up)',
  'StudentsController.createStudent': 'the student record (people data), not on #1266.1',
  'StudentsController.checkDuplicateDetailed': 'a read with a POST body',
  'StudentsController.importStudents': 'import job; each enrollment it makes is audited (STUDENT_ENROLLED)',
  'StudentsController.importStudentsIemis': 'import job; each enrollment it makes is audited (STUDENT_ENROLLED)',
  'StudentsController.linkGuardianToUser': 'guardian portal link: Platform Core people audit',
  'StudentsController.repairGuardianLink': 'guardian portal link: Platform Core people audit',
  'StudentsController.createStudentLogin': 'student login: Platform Core people audit',
  'StudentsController.updateStudent': 'the student record (people data), not on #1266.1',
  'StudentsController.updateStudentDescriptors': 'the student record (people data), not on #1266.1',
  'StudentsController.deleteStudent': 'the student record (people data), not on #1266.1',
  'StudentsController.undoGenericImport': 'undo of an import job; each removal is the one-student removal (deleteStudent, exempt above) and each enrollment it ends goes through withdrawStudent',
};

const controllers = [GradesController, GradingPolicyController, SectionAttendanceController, AttendanceController, SectionsController, EnrollmentController, AdmissionsController, StudentsController, ApprovalsController, IncidentsController, HealthAlertController];
const WRITES = new Set([RequestMethod.POST, RequestMethod.PUT, RequestMethod.PATCH, RequestMethod.DELETE]);
// The day-state writer (#1658) audits every transaction it commits (attendance-day-writer.spec.ts).
const WRITER = /this\.(audit|auditService\(\)|academicAudit\(\))\.(commit|put|update|transact)\(|AttendanceDayWriter\(this\.dynamoDBClient, this\.audit\)/;

function source(cls: Class, name: string): string {
  const fn = (cls.prototype as Record<string, unknown>)[name];
  if (typeof fn !== 'function') throw new Error(`${cls.name}.${name} is not a method`);
  return fn.toString();
}

function reachesWriter(cls: Class, name: string, seen = new Set<string>()): boolean {
  if (seen.has(name)) return false;
  seen.add(name);
  const body = source(cls, name);
  if (WRITER.test(body)) return true;
  const own = Object.getOwnPropertyNames(cls.prototype);
  return [...body.matchAll(/this\.(\w+)\(/g)].map((m) => m[1]).filter((m) => own.includes(m)).some((m) => reachesWriter(cls, m, seen));
}

function writeRoutes(controller: Class): string[] {
  return Object.getOwnPropertyNames(controller.prototype).filter((name) => {
    const fn = (controller.prototype as Record<string, unknown>)[name];
    return typeof fn === 'function' && Reflect.hasMetadata('path', fn) && WRITES.has(Reflect.getMetadata('method', fn));
  });
}

describe('academic audit coverage (ACAD-10.B01, #1266.1)', () => {
  it.each(covered.map((c) => [`${c.controller.name}.${c.handler}`, c] as const))('%s reaches the audit writer', (_name, c) => {
    expect(writeRoutes(c.controller)).toContain(c.handler);
    expect(source(c.controller, c.handler)).toMatch(new RegExp(`\\.${c.method}\\(`));
    expect(reachesWriter(c.service, c.method)).toBe(true);
    const file = fs.readFileSync(path.join(SRC, c.file), 'utf8');
    for (const action of c.actions) expect(file).toContain(`'${action}'`);
  });

  it('every write route in these controllers is covered or exempt with a reason', () => {
    const listed = new Set([...covered.map((c) => `${c.controller.name}.${c.handler}`), ...Object.keys(exempt)]);
    const unclassified = controllers.flatMap((ctl) => writeRoutes(ctl).map((h) => `${ctl.name}.${h}`)).filter((r) => !listed.has(r));
    expect(unclassified).toEqual([]);
  });

  it('nothing is both covered and exempt, and every exemption names a real write route', () => {
    const routes = new Set(controllers.flatMap((ctl) => writeRoutes(ctl).map((h) => `${ctl.name}.${h}`)));
    for (const key of Object.keys(exempt)) {
      expect(routes.has(key)).toBe(true);
      expect(covered.some((c) => `${c.controller.name}.${c.handler}` === key)).toBe(false);
    }
  });

  it('the check fails for a write that skips the writer', () => {
    class Unaudited {
      save(): Promise<void> { return this.write(); }
      write(): Promise<void> { return (this as unknown as { dynamoDBClient: { putItem(): Promise<void> } }).dynamoDBClient.putItem(); }
    }
    class Audited {
      save(): Promise<void> { return this.write(); }
      write(): Promise<void> { return (this as unknown as { audit: { put(): Promise<void> } }).audit.put(); }
    }
    expect(reachesWriter(Unaudited, 'save')).toBe(false);
    expect(reachesWriter(Audited, 'save')).toBe(true);
  });
});
