# SEE / NEB result formats: audit (#1932 C1)

Status of the epic as built, 2026-12-18. Read-only on results: nothing here changes an exam, a mark or a result card.

## What exists
- C1.2 Grade points: result cards carry per-subject `grade`, `gpa`, `notGraded` and the term GPA; the grade scale itself is school configuration (archetype defaults), not a country branch.
- C1.3 Theory / practical / internal parts: `ResultCardCourseScore.components` (operator-chosen codes, so internal assessment shows only where a school set it up as a component) prints under the subject as `label  obtained / full`, taken straight from the card; nothing is computed or captured here, and a part's own grade is not invented (the card holds none); NG (`notGraded`) prints "NG" with no grade point and is left out of the GPA.
- C1.4 Layouts: `gradeSheetFormat` picks SEE for grade 10, NEB for 11 and 12, the school's own report card otherwise, read from the school's grade label at print time (canonical projection, school codes untouched). Templates SEE_GRADE_SHEET, NEB_GRADE_SHEET, REPORT_CARD on pdf-renderer, English and Nepali.
- Transcript: latest terminal card per year; cumulative GPA is credit-weighted when every graded subject has credit hours, else the mean of yearly GPAs.
- QR verify and serials: every grade sheet is an issued document (serial, verify mark, audit, revoke, duplicate).
- C1.5 Class print (this change): `POST /academics/sections/:id/grade-sheets` issues a classroom's sheets for one exam, 5 new sheets per call (one issue takes about 5.5 s on prod; 29 s gateway limit), repeatable until `remaining` is 0; TenantAdmin, Principal and VicePrincipal; flag `acadResultPapers`.
- C1.5 Class PDF: `GET /academics/sections/:id/grade-sheets.pdf?examId&offset&limit` (send `Accept: application/pdf`) merges the already-issued sheets of a window of up to 10 students (roster order) into one PDF, reading each student's stored, scanned original of the exam's published card (revoked, duplicate or not-ready sheets are left out) and writing one `ISSUED_DOCUMENT_VIEWED` audit row per sheet. The client pages `offset += limit` over the roster (a window with nothing to print answers 404 `GRADE_SHEETS_NONE`; a merged file over 4.4 MB, so its base64 stays under the 6 MB Lambda response, answers 413 `GRADE_SHEETS_TOO_LARGE`). It never issues: print first with the POST.

## Not verified
The official NEB / CDC grading text was not available from a primary source here: the NEB site was not reachable and third-party pages disagree (the D band's lower bound, the pass rule, whether the SEE GPA is credit-weighted). A second search on 2026-12-18 again found only commercial calculator pages (A+ 4.0 down to D 1.6, NG below 35; one calls the 1.6 band D+ at 35–40, one says NG also applies under 40% internal, one weights the GPA by credit hours). The scale and the GPA formula are therefore **not verified against primary text**, and this change does not alter either. Before the sheet is issued for a board exam, a person at the school should compare one printed sheet against the board's published scheme.

## Not done here
- Marks capture changes: none (pilot is in exams).
