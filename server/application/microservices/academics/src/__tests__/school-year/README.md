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
| Letter bands and points | Seeded per kind of school, editable (`archetype-defaults.ts`) | Nepal: see below |
| Divisions 85 / 65 / 50 / 40 | Seeded, editable (`grading-policy.service.ts`) | none found |
| Pass mark per paper and part | Set on each exam paper; default 35% or 60% | Nepal: see below |
| Absent = NG, 0 points, counts in the total | Code decision (#1581) | none |
| Position by total within a grade, ties share | Product expectation; not written anywhere | none |
| Year end from the final exam and attendance minimum (80% / 90%) | `promotion-rules` | none |
| Attendance weights | School counting policy (`common-policies.ts`) | Ed-Fi records the event; weighting is local |

## Nepal: unconfirmed differences

Only secondary sites could be read; the official Letter Grading Directive (2083) has not been checked.
They say: below 35% is NG (the seeded scale still gives D at 20 and E below); a failed theory or practical
part makes the subject NG (the card still shows a letter and points); no GPA while any subject is NG (the
card shows one); practical/internal minimum is 40% according to some and not others.

## Choices a school might not expect

- Dropping the lowest coursework score never drops a missing (zero) one. The expected figures follow the code.
- A US-style school sees NG, not F, for an absent paper.
- Position includes students who failed, and compares raw totals.

## Not covered

No such feature: withholding one result from a bulk publish, grace marks, school-exam supplementary or retake,
weighting several terms into the year result (only the final exam counts). The promotion rule's passing
percentage is stored and shown but not used in the decision. A student absent from every paper is not in the data.
Nothing here runs against a live service: screens, PDFs, roles and stored records are not exercised.
