# Academics Core owner decisions

**Status (2026-11-20).** The owner adopted the recommended default for POL-A1, A3, A4, A5 (with the rule below for schools that designate none) and A6, and parked POL-A2 with messaging. Each section records its decision. A flag that depends on a decision is still turned on only after deploy, through off, warn and on. Every `acad*` flag reads `on` and `enforce` as the same full behaviour (`academicFlag` in `libs/common-utils`); `warn` only counts. The register is on #1279.

## POL-A1 · Where do section and roll number belong?

**Options.** Put both on the Student, put the register position on the annual school enrollment, or attach it to a dated StudentSectionAssociation for the register section.

**Recommended default.** Use the association with the register section, including its academic year and enrollment dates. Keep the roll as a school-local label. A PABSON pupil can change from one section to another during the year, and the same pupil can attend several subjects concurrently. The Ed-Fi association preserves these distinctions. A move ends the old assignment while keeping its printed roll historically readable.

**Blocked.** ACAD-5.B09 (#1260.1) needs the storage scope, uniqueness rule, bulk-edit semantics and treatment of a pupil with no register section. Coordinate the register choice with POL-A5. Source requests #1246 and #1260.

**Decision (signed 2026-11-20).** Recommended default adopted. Unblocks `acadRollNumbers` (ACAD-5.B09).

## POL-A2 · Which recipients, channels, consent and templates may messaging use?

**Options.** In-app only, in-app plus school-approved email for staff, or external delivery including school-approved SMS for guardians. Consent may be explicit per channel or delegated to a school policy with recorded evidence.

**Recommended default.** Begin with staff in-app, with email enabled by school choice. Enable absence SMS only for a verified authorized guardian with recorded channel-specific consent and an approved school-language template. Resolve recipients through current StaffSectionAssociation and StudentParentAssociation relationships. A shared number or directory match alone does not establish that a PABSON school may disclose absence information. Record the actual outcome per recipient, including suppressed delivery.

**Blocked.** ACAD-9.B01/B02 (#1251) need the owner’s decisions on channel, consent evidence, opt-out, template ownership and send-log access. Phase two separately requires the owner’s go.

**Decision (2026-11-20).** Parked. Messaging to staff, guardians and students is roadmap work, not this release. The recommended default stays as the design for that work. `acadStaffMessages` and `acadAbsenceTexts` stay off.

## POL-A3 · Which grading scale applies, and which pupils receive pass/fail judgments?

**Options.** Keep the existing school policy, adopt a specified NEB revision for new PABSON defaults, or let schools select effective-dated versions. For K/KG and other pre-primary labels, record marks with or without a pass/fail judgment.

**Recommended default.** Preserve each school’s saved policy and finalized grades. Use the checked-in PABSON scale in shared-types 0.105.0 as a compatibility baseline for fixtures (4.0 GPA, a 35-point pass boundary and a separate terminal NG). The owner must identify the governing NEB publication and effective cohort before calling a revision official. Keep K/KG, ECD and PPC observations visible without pass/fail, as in the current classroom UI. An Ed-Fi Grade belongs to a GradingPeriod and can retain the scheme used at issuance.

**Blocked.** The values used by ACAD-1.B02/B05/B12 and ACAD-4.B06/B08 need sign-off. Full reads, DTO validation and preserving terminal flags can proceed independently. Source requests #1248, #1249 and #1252.

**Decision (signed 2026-11-20).** Recommended default adopted: saved school policies and finalized grades are preserved, the PABSON 0.105.0 scale is the baseline, and ECD, PPC and K/KG are recorded without pass/fail. The governing NEB publication is named before any revision is called official. Unblocks `acadPrePrimaryUnjudged` and `acadRederiveLetters`.

## POL-A4 · What produces the official term result?

**Options.** Formal exams alone, classroom assessment alone, or an explicit weighted composition, potentially varying by school, grade band or term.

**Recommended default.** Keep the existing exam-based result-card path as the source of issued results until a school has an approved composition. Show classroom marks separately. Do not infer weights from missing scores. PABSON internal assessments and board examinations can have different purposes. Ed-Fi GradebookEntry and StudentGradebookEntry provide evidence, while a Grade for a GradingPeriod records the adopted outcome.

**Blocked.** Any unified result calculation or change to issued report-card semantics in ACAD-1.B12, ACAD-4.B03/B04/B06 and reporting needs a signed source, weights, rounding and missing-data policy. Source requests #1248, #1249 and #1252.

**Decision (signed 2026-11-20).** Recommended default adopted. The exam result card stays the official result until a school approves a composition.

## POL-A5 · Which classrooms are expected to keep the daily register?

**Options.** All scheduled sections, explicitly designated register sections, or a school-specific attendance model with separate homeroom and period responsibilities.

**Recommended default.** For a school using a daily register, designate its register sections and use their effective meetings and school calendar to decide which are due. Leave subject sections free to record lesson attendance. StudentSectionAttendanceEvent is evidence for one section. Derive StudentSchoolAttendanceEvent under the school’s attendance policy, without marking other classrooms complete. Confirm how schools without a homeroom designate a register.

**Blocked.** ACAD-7.B08 and completeness reporting in ACAD-7.B02 need the designation and legacy default. ACAD-1.B09 can correct section-event attribution now. Source requests #1247, #1250 and #1264.

**Decision (signed 2026-11-20).** Recommended default adopted. A school that designates no register classroom keeps today's behaviour: every classroom that meets that day is due, so completeness reporting still works for schools that never designate one. Unblocks `acadRegisterSections`.

## POL-A6 · Are archived courses and test student records the same lifecycle state?

**Options.** Use one suppression flag for both or give archival and test-data exclusion distinct meanings.

**Recommended default.** Separate them. Archive a Course to close it to future offerings while retaining historical grades and associations. Mark a test Student under a school-leader permission and exclude it from official PABSON reporting, preflight and relevant counts. A withdrawn, graduated or transferred StudentSchoolAssociation remains real history. Keep any correction to an already issued report explicit and auditable.

**Blocked.** ACAD-2.B07, ACAD-4.B07, ACAD-5.B07 and the test-data check in ACAD-10.B02 need the signed visibility and reporting rules. Source requests #1254, #1258, #1265 and #1267.

**Decision (signed 2026-11-20).** Recommended default adopted: archive and test records are separate states. Unblocks `acadCourseArchive`, `acadTermCourseLock` and `acadTestRecords`.
