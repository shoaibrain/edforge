# A made-up school year, checked against its own answers

`build_year.py` makes two schools (Nepal-style division scheme, US-style letter scheme), three grades each,
four exams, coursework and a year of attendance, and works out every expected figure from the rules in its
header. It shares no code with the backend. `school-year.spec.ts` replays `year.json` through the real code.

    python3 build_year.py && (cd ../../../../.. && npx jest microservices/academics/src/__tests__/school-year)

Messy cases: absent paper, late joiner, leaver, corrected mark, late retake, theory failed with high
practical, one mark under the pass mark, ties, band and division edges, optional subject, low attendance.

## Where the rules come from

| Rule | Source in the product | Outside source |
|---|---|---|
| Letter bands and points | Seeded per kind of school, editable (`archetype-defaults.ts`) | Nepal: directive, see below |
| Divisions 85 / 65 / 50 / 40 | Seeded, editable (`grading-policy.service.ts`) | none found |
| Pass mark per paper and part | Set on each exam paper; default 35% or 60% | Nepal: directive, see below |
| Absent = NG, 0 points, counts in the total | Code decision (#1581) | none |
| Position by total within a grade, ties share | Product expectation; not written anywhere | none |
| Year end from the final exam and attendance minimum (80% / 90%) | `promotion-rules` | none |
| Attendance weights | School counting policy (`common-policies.ts`) | Ed-Fi records the event; weighting is local |

## Nepal

The expected figures follow the Letter Grading Directive 2083: A+ 90 down to D 35, NG below 35 (schedule 1);
theory needs grade D (35%) and internal or practical grade C (40%) (section 6(2)). This is also the recorded
product decision (EX-12/MK-15). The directive was read from a stamped copy hosted on edusawal.com; the
official file host could not be reached. A new school is seeded with this scale (PR 2698). Schedule 2 of the directive (D+, D and E below 35%) is
only for 2079 candidates sitting a grade improvement exam; a school that saved that scale keeps it until
it edits it.

The directive also requires 75% attendance to sit the deciding exam (section 4(2)); the test does not cover it.

## Choices a school might not expect

- A US-style school promotes on the letter: a failed practical or theory part inside a passing letter does not hold a student back (PR 2572).
- Dropping the lowest coursework score never drops a missing (zero) one. The expected figures follow the code.
- A US-style school sees NG, not F, for an absent paper.
- Position includes students who failed, and compares raw totals.

## Not covered

No such feature: withholding one result from a bulk publish, grace marks, school-exam supplementary or retake,
weighting several terms into the year result (only the final exam counts). The promotion rule's passing
percentage is stored and shown but not used in the decision. A student absent from every paper is not in the data.
Nothing here runs against a live service: screens, PDFs, roles and stored records are not exercised.
