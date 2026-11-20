# Student counts: what each number counts

CORE-12.B01 (finding UX-20). The audit saw three different student numbers for one school: 261 enrolled, 298 student rows and 292 finance accounts. It also saw two section numbers: 10 on Home and 8 on Classrooms. This note defines each number, says how they relate, and gives a procedure to reconcile them for any school.

## Sections

**Active sections** means a school's sections that meet all three conditions:
- they have a course (`courseId`), so legacy homeroom rows are excluded;
- they are active (`isActive`);
- they belong to the selected academic year.

Classrooms already counted this way. The dashboard overview counted every active section of every year, and included legacy homeroom rows. From 12.B01 on it applies the same three conditions:
- it uses the academic year it is given, or the school's current year when none is given;
- it reads every page, not only the first.

A Teacher still sees only their own sections.

The Home page's 10 vs 8 came from the year filter. 12.F01 moves Home onto the overview's year-scoped count, so the two pages agree.

## Students

| Number | Where it appears | What it counts |
|---|---|---|
| **Enrolled** | Home and Academics dashboard, enrollment summary | The selected year's enrollment records at the school whose status is `enrolled` or its alias `active`. |
| **Students** | The students list | The student records whose primary school is this school, in any status. |
| **Finance accounts** | Finance student accounts | One billing account per student per school, created the first time the student is billed there. |

From 12.B01 on, the dashboard overview and `GET /academics/schools/:schoolId/years/:yearId/enrollments/summary` compute **Enrolled** with one function (`summariseEnrollments` in `academics/src/enrollment/enrollment-counts.ts`). That function:
- reads every page, where before only the first 1000 records were read;
- counts `active` as `enrolled`, where before an `active` record was left out of the total.

### Why the three differ, and by how much they should

- **Students − Enrolled.** These are students who are on the roster but not currently enrolled this year:
  - a `pending` or `provisional` enrollment (provisional rows come from a promotion commit until results are published);
  - `withdrawn` or `graduated`, while still carrying the school as their primary school;
  - no enrollment record for the selected year at all (for example, a student created without an enrollment).

  Before 12.B01 the gap also held `active`-spelled enrollments and anything past the first page.
- **Finance accounts vs Students.** These are not two counts of the same thing. The two sets differ in both directions:
  - **Accounts but no roster row.** Accounts are never deleted: they carry the student's ledger. So a student who transferred away keeps an account here while leaving this school's roster.
  - **Roster row but no account.** A student who was never billed at the school has no account. That covers no fee structure for their grade, a student created without an enrollment, or an enrollment whose billing webhook failed (the FIN-1.7 backfill covers those).

  So 292 vs 298 is the net of those two groups, not an error in either number.

### Reconciling a school (owner-run, read-only)

For one school and academic year:

1. **E** = enrollment records for the year, by status, from the enrollment summary (`byStatus`). Enrolled = `byStatus.enrolled`.
2. **S** = student records on the roster, by status, from the students list filtered by each status.
3. **A** = billing accounts at the school, from the finance student accounts list.
4. Check:
   - **S − Enrolled.** It should equal the roster students whose enrollment this year is not `enrolled`/`active`, plus those with no enrollment this year. Any other difference is drift: report it as an R-finding through `core-iam-reconcile`.
   - **A.** It should equal the students ever billed at the school: the roster students with an account, plus the transferred-out students with an account. A roster student with a current enrollment but no account is a missed billing webhook, which is a FIN-1.7 backfill candidate.

Record only the counts and the classification in any write-up. No tenant, school or student identifiers.
