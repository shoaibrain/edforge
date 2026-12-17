# Generic Excel import templates and incumbent mapping (#1978)

Status: design, 2026-12-17. Lane G. Reviewer: R3.
Feeds the importer (#1939). The mapping from one real incumbent export waits on a sample file shared with the school's permission (owner step); this doc defines everything that does not need that file.

## 1. What the importers accept today (main `12f102f`)

| Import | Route | Rows | Fields read by the server |
|---|---|---|---|
| Students | `POST /academics/students/import` (dry run, background job) | 1,000 (200 without a background job) | `firstName`, `lastName`, `birthDate` or `dateOfBirth` (YYYY-MM-DD), `gender`, `gradeLevel` or `currentGradeLevel`, `section`/`sectionName`, `guardianName`, `guardianPhone`, `guardianEmail`, `guardianRelationship`, `guardian2Name`, `guardian2Phone`, `guardian2Email`, `guardian2Relationship` (`academics/src/students/generic-import.ts`) |
| Staff | `POST /staff/import` (TenantAdmin) | 200 | `firstName`, `lastName`/`lastSurname`, `email`, `phone`, `role`, `gender`, `hireDate`, `staffUniqueId`, `title` (`identity/src/staff/staff-import.ts`) |
| Fee list | `POST /finance/schools/{schoolId}/fee-structures?action=import` | 100, one year | `name`, `feeType`, `amount`, `frequency`, `grades`, `optional`, `description`, `replace` (`finance/src/fee-structures/fee-structure-import.ts`) |
| Previous dues | `POST /finance/schools/{schoolId}/student-accounts/opening-balances/import` | 100 | `studentId` (EdForge id), `amount`, `asOf` (YYYY-MM-DD, not in the future), `note` (`finance/src/student-accounts/opening-balance-import.ts`) |

A file with one name column can map it to `fullName` (an `IMPORT_MAPPING_FIELDS` entry the frontend splits before sending). Saved column mappings per school and source exist (`PUT /academics/schools/{schoolId}/import-mappings/{source}`, source is a lowercase slug), so a school maps an incumbent file once.

### Findings

1. **The frontend student template is behind the server.** The frontend's `TEMPLATE_FIELDS` (`apps/academics/src/lib/school/import.ts` in the frontend repo) has no `section`, no relationship columns and no second guardian, all of which the server accepts since #2027. Ask on #2200.
2. **`reportingId` is a mapping field** (shared-types `IMPORT_MAPPING_FIELDS`) but `generic-import.ts` reads no `reportingId` column. Whether the frontend maps it into another field before sending is not verified here; the importer owner checks it and either reads it (as the EMIS id for PABSON) or drops it from the mapping fields.
3. **Previous dues need the EdForge student id**, which no school has in a spreadsheet. The template for this import must be generated from the roster (section 3).

## 2. Decision: templates are data, rendered by the frontend

- One definition per import in shared-types (`packages/shared-types/src/import/import-templates.ts`, new, owned by the contract lane): column key, label (English and Nepali), required or optional, allowed values with their accepted spellings, an example value, and a note.
- The server classifiers keep their own alias tables; a spec checks that every template column is a field the classifier reads and every allowed value parses. Template and server cannot drift.
- The frontend builds the `.xlsx` with the `xlsx` package it already ships in the academics app (no new dependency, no file stored in the repo, nothing in S3).
- Workbook layout: sheet **Data** (header row = column labels, one example row marked "delete me"), sheet **Values** (allowed values per column), sheet **Read me** (one line per column, dates as YYYY-MM-DD, phone with country code optional, max rows).
- Dates: the template asks for the date as the school writes it in its calendar setting. For a Bikram Sambat tenant the frontend converts BS to AD with the shared converter before sending (DR-020); the server only accepts YYYY-MM-DD AD.
- Archetype-aware: grade values come from the school's own `enabledGradeLevels` (school-first); relationship and role lists are the same for every archetype.

## 3. The four templates

**Students** (required: first name, last name, date of birth, gender, grade; `generic-import.ts` refuses a row without a valid date of birth or a known gender):
First name, Last name, Date of birth, Gender (male, female, other, prefer not to say), Grade (the school's own labels), Section (for example A), Guardian name, Guardian phone, Guardian email, Relationship (mother, father, guardian, grandparent, sibling, aunt, uncle, local guardian, elder sibling, other), Second guardian name, phone, email, relationship.

**Staff** (required: first name, last name, email):
First name, Last name, Email, Phone, Role (teacher, principal, vice principal, counselor, librarian, nurse, admin staff, support staff, IT staff, substitute, contractor; "head teacher" and "accountant" are accepted spellings), Gender, Hire date, Staff id (generated from initials when blank), Title.

**Fee list** (required: name, fee type, amount, frequency):
Fee name, Fee type (tuition, admission, exam, transport, library, lab, hostel, uniform, miscellaneous, custom), Amount, Frequency (monthly, quarterly, term, annual, one time), Grades (blank or "all" for every grade), Optional (yes for fees billed only to chosen students, such as bus or hostel), Description.

**Previous dues** (generated, not blank): the frontend downloads the school's current roster as the Data sheet with Student id (hidden column), Student name, Grade, Section filled in, and empty Amount, As-of date and Note columns. The school fills amounts only; the upload sends `studentId` from the hidden column. Rows with no amount are skipped.

## 4. Mapping an incumbent export

1. The owner obtains one real export from a pilot school with its written permission (owner step; never committed, never attached to an issue).
2. An agent maps its headers to the template fields on a copy with names replaced, records the result as a saved mapping source (for example `incumbent-a`), and lists every column with no EdForge field.
3. The mapping table goes into this doc as section 5, headers only, no data.
4. Columns with no field are triaged: ignore, map to notes, or a new field request to the owning lane.

## 5. Incumbent mapping

Waiting on the sample export (owner, #1978).

## 6. Work that follows

1. Contract lane: `import-templates.ts` with the four definitions and the drift spec.
2. Frontend (#2200): render the workbooks; add the missing student columns; previous-dues roster download.
3. Importer owner: resolve finding 2 (`reportingId`).

## 7. Review

R3 verdict at 23bd827: one fix (date of birth and gender are required) and one nit (`fullName`). Both fixed in this commit.
