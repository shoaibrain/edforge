# Attendance membership and metric contract (#1655)

Status: accepted (decision on #1655, 2026-12-13).
Code: `packages/shared-types/src/utils/attendance-metrics.ts` (membership resolver #1670, metrics library #1673).
Golden tests: `packages/shared-types/src/utils/__tests__/attendance-metrics.spec.ts` — fixture ids below match its `describe` blocks.

## Definitions

| Term | Meaning |
|---|---|
| School day | A date the school calendar marks instructional. The calendar is sparse: it stores closed and special days; every other date falls back to the school week (`SchoolCalendarService.range`). |
| Membership span | Inclusive `[entry, exit]` of a valid school association. Open statuses (enrolled, active, suspended) have no end. Ended statuses (withdrawn, graduated, transferred, completed, expelled) end on `exitWithdrawDate` inclusive. A legacy row with no status ends on its exit date when it has one. |
| Not a member | pending or provisional association; tombstoned association (`isActive: false`); ended association with no exit date; any test record. |
| Test record | `Student.isTestRecord` (canonical) **or** the association's denormalized `isTestRecord`. Either removes the student everywhere. Reconciliation is by `studentId` only; names play no part. |
| Expected days | School days inside the student's spans, through `throughDate` (the period end, or today for the current period). Field `schoolDays` (unchanged meaning). |
| Recorded days | Expected days with a record. Field `totalSchoolDays` (unchanged meaning). |
| Attended days | Sum of day weights over recorded days, one decimal. |

## Day weights

| Status | Weight | Counted as |
|---|---|---|
| present, late, tardy (alias of late), remote | 1 | present |
| early departure | 1 | present |
| half day | 0.5 (policy `partialDayWeights`) | present, and in `halfDays` |
| absent | 0 | absent |
| excused (absence with a reason) | 0 under the default `absent_for_rate`; 1 under `present_for_rate` | excused; Ed-Fi `Excused Absence` |

A date with several records counts once, at its best weight. Chronic absence counts excused as absent (`chronicCountsExcused`, default true) and needs at least 10 expected days, otherwise "insufficient data".

## Rates

All are percents to one decimal, capped at 100, and **null when the denominator is 0** (null = not computable; 0 = zero).

- `expectedRate` = attended ÷ expected — the headline rate.
- `markedRate` = attended ÷ recorded.
- `coveragePct` = recorded ÷ expected.
- Totals over students or days are sums of the parts; rates come from the sums, never a mean of rates.

## Rounding

- Internal reports keep attended days to one decimal.
- IEMIS takes whole days per student per month, rounded half up: `iemisAttendanceDays` (2.5 → 3, 2.4 → 2).

## Record classification and anomalies (#1670)

Only records inside a member's span **and** on one of their expected days count. Everything else is listed, never counted, never deleted:

| Kind | Rule |
|---|---|
| `orphan` | the student has no valid membership in the year |
| `out_of_span` | member, but the date is before entry or after exit |
| `off_calendar` | in span, but not a school day (weekend, holiday, a make-up day missing from the calendar) |
| `pending` | the student's only association is pending or provisional |
| `undated_exit` | the student's only association ended with no exit date |
| test | dropped silently; the student count is `excludedTestRecords` |

Any listed anomaly sets `complete: false` on the monthly report and the IEMIS export: the return must not be filed as final until the anomaly is resolved (fix the association, the calendar, or the record). No orphan ever gets a denominator.

## Hand-computed fixtures

Week W = 2026-04-12 … 2026-04-16, all school days.

**F1 five students over five days** (P present, A absent, H half day, E excused, L tardy, D early departure, – none):

| Student | Marks | Expected | Recorded | Attended | expectedRate | markedRate | coveragePct |
|---|---|---|---|---|---|---|---|
| S1 | P P P P P | 5 | 5 | 5 | 100 | 100 | 100 |
| S2 | P A P A P | 5 | 5 | 3 | 60 | 60 | 100 |
| S3 | P H H P E | 5 | 5 | 1+0.5+0.5+1+0 = 3 | 60 | 60 | 100 |
| S4 | P L D – – | 5 | 3 | 3 | 60 | 100 | 60 |
| S5 | – – – – – | 5 | 0 | 0 | 0 | null | 0 |
| Total | | 25 | 18 | 14 | 56.0 | 77.8 (14/18) | 72.0 |

**F2 one marked day of 22:** expected 22, recorded 1 present → attended 1, expectedRate 4.5 (1/22), markedRate 100, coveragePct 4.5. The report never shows an unlabeled 100%.

**F3 nothing expected:** expected 0 with one record on a Saturday → `offCalendarRecords` 1, every rate null. Two records on one date (absent, half day) → recorded 1, attended 0.5.

**F4 policy overrides:** `present_for_rate` → one excused day attends 1 and stays in `excusedDays`. `partialDayWeights.half_day = 0.25` → two half days attend 0.5.

**F5 IEMIS rounding:** 2.5 → 3, 2.4 → 2, 0.5 → 1, 3 → 3, 0 → 0, 14.5 → 15.

**F6 membership over W:**

| Student | Association(s) | Result | Expected days in W |
|---|---|---|---|
| A | enrolled, entry 04-01 | member | 5 |
| B | withdrawn, exit 04-14 | member to 04-14 | 3 |
| C | pending | not a member (`pending`) | — |
| D | enrolled, association test flag | test | — |
| E | enrolled, canonical `Student.isTestRecord` only | test | — |
| F | withdrawn, no exit date | not a member (`undated_exit`) | — |
| G | transferred, 04-15 … 04-30 | member from 04-15 | 2 |
| H | provisional + enrolled | member (the valid association wins) | 5 |
| I | suspended | member (still enrolled) | 5 |
| J | expelled, exit 04-12 | member to 04-12 | 1 |
| K | enrolled, `isActive: false` | not a member | — |

Records: A on 04-12 counts; X (no association) is an orphan, and C's record is listed as `pending` (the resolver classifies it with orphans); B on 04-15 and G on 04-13 are out of span; E is a test record.

## Endpoint map

| Endpoint | Current | Target / status | Owner |
|---|---|---|---|
| `GET /academics/attendance/monthly-report` | rows by membership, records counted on any date | membership + in-span school-day records; additive `attendedDays`, `halfDays`, `iemisAttendanceDays`, `expectedRate`, `markedRate`, `coveragePct`, `totals`, `anomalies`, `complete` — **migrated** | #1675 |
| `POST /academics/attendance/iemis-export` | separate recompute, persisted monthly rows, half day = whole day | same projection as the monthly report; `presentDays` = IEMIS whole days; no persisted aggregate — **migrated** | #1675 |
| `GET /academics/attendance/summary` (daily), `…/overview` today card | rate ÷ enrolled with a recorded-count fallback | additive `expectedStudents`, `recordedStudents`, `attendedWeight`, `expectedRate`, `markedRate`, `dayState`; test associations out — **migrated**; `attendanceRate` kept as is | #1674 |
| `GET /academics/attendance/trend`, overview `trend` | only days with records | every school day; `dayState` `recorded`/`unmarked`/`unavailable` — **migrated** (dashboard home trend keeps recorded-only) | #1674 |
| overview `periodAverages` | mean of daily rates | weighted expected rate; `periodMetrics` adds marked, coverage, unmarked and unavailable days — **migrated**. The year average still reads at most 90 days. | #1674 |
| overview `breakdowns` | attended ÷ recorded per grade/weekday | legacy exception (decision on #1673, 2026-12-14): marked-rate semantics, labelled as such; a grade or weekday cut has no single student span | #1673 |
| student list rate, student profile summary, student trends | recorded-day denominator over any record | **migrated** (#1673): records counted only on the student's expected days (span + school days); additive `expectedDays`, `attendedDays`, `expectedRate`, `markedRate`, `coveragePct` (trends: `expectedDays`, `coveragePct`). `rate` keeps its meaning (= `markedRate`). Per-student headline is `markedRate` shown with `coveragePct`: an unmarked day is unknown, not an absence, and a teacher's missed register must not make a child look absent. `expectedRate` is for reports. | #1673 |
| alerts, chronic | recorded days; chronic `MIN_RECORDED_SCHOOL_DAYS` 10 | assigned | #1676 |
| Ed-Fi exports | — | assigned | #1685 |
| guardian / parent views | student summary | follows the student profile summary above (same fields) | #1673 |

No legacy field is repurposed except `periodAverages`, whose numbers now carry the weighted expected rate (its old mean of daily rates had no stated semantics), and the IEMIS template's `total_attendance_days`, which now carries whole attended days.
