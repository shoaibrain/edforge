/**
 * Academics Domain Schemas
 * 
 * Re-exports all academics-related Zod schemas and types.
 */

export * from './student.schema';
export * from './student-relationships.schema';
export * from './duplicate-dismissal.schema';
export * from './shared-contact.schema';
export * from './contact.schema';
export * from './student-import.schema';
export * from './classroom.schema';
export * from './attendance.schema';
export * from './section-attendance.schema';
export * from './attendance-policy.schema';
export * from './daily-attendance.schema';
export * from './attendance-follow-ups.schema';
export * from './watch-list.schema';
export * from './school-calendar.schema';
export * from './monthly-attendance-report.schema';
export * from './grade.schema';
export * from './assignment.schema';
export * from './course.schema';
export * from './course-rules.schema';
export * from './grade-level-rules.schema';
export * from './course-section.schema';
export * from './section-rules.schema';
export * from './sections-summary.schema';
export * from './class-teachers.schema';
export * from './dashboard-overview.schema';
export * from './timetable.schema';
export * from './setup-attention.schema';
export * from './course-offering.schema';
export * from './course-offering-copy.schema';
export * from './grading-policy.schema';
export * from './classwork.schema';
export * from './classroom-stream.schema';
export * from './admit-card-status.schema';
export * from './classwork-due.schema';
export * from './learning-standard.schema';
export * from './student-document.schema';
export * from './issued-document.schema';
export * from './student-leave.schema';
export * from './collectors.schema';
export * from './residential.schema';
export * from './guardian-consent.schema';
export * from './inquiry.schema';
export * from './transport.schema';
export * from './health-alert.schema';
export * from './device.schema';

// Sprint A.3 — Exam Subsystem (term-end exam + per-course + per-score)
export * from './exam.schema';
export * from './exam-course.schema';
export * from './exam-score.schema';
export * from './exam-score-sheet.schema';  // #2380

// Sprint A.4 — Result Subsystem (per-student per-term ResultCard)
export * from './result-card.schema';

// Sprint D.2 — PromotionRule + cross-year handoff
export * from './promotion-rule.schema';
export * from './promotion-evaluation.schema';

// EPIC-FB Sprint FB-1 — FamilyGroup (sibling linkage for family billing)
export * from './family.schema';

// #1948 — tags and saved groups
export * from './people-tags.schema';

// Sprint D.3 — ExternalAssessment family (foundation)
export * from './external-exam-shared.schema';
export * from './rubric-category.schema';
export * from './external-exam-registration.schema';
export * from './internal-assessment.schema';
export * from './external-exam-admit-card.schema';
export * from './external-exam-result.schema';
export * from './external-exam-retake.schema';
export * from './messaging.schema';
export * from './academic-audit.schema';
export * from './score-share.schema';
export * from './academic-repair.schema';
export * from './document-catalog.schema';
export * from './diary.schema';
export * from './record-document.schema';
export * from './notice.schema';
export * from './ptm.schema';
export * from './approvals-inbox.schema';
export * from './guardian-form.schema';
export * from './section-copy-year.schema';
export * from './section-add-class.schema';
export * from './class-fix.schema';
export * from './library.schema';
export * from './lesson-log.schema';
export * from './cover-offer.schema';
export * from './incident.schema';
export * from './health-room.schema';
