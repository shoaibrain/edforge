# ADR: attendance day-state — one owner per student-day (#1654)

Status: accepted (decision on #1654, 2026-12-13; amended 2026-12-14 by the #1659 decision).
Built in: `server/application/microservices/academics/src/attendance-day/` (`day-state.ts`, `attendance-day-writer.ts`), behind the `acadDayState` flag.

## Context

Students sit several classes a day. Each class records a section mark (Ed-Fi `StudentSectionAttendanceEvent`).
IEMIS daily counts and Ed-Fi `StudentSchoolAttendanceEvent` need exactly one school-day status per student per date.
Before this ADR the school-day row was derived from whichever section saved last, through eventually consistent index reads, so two concurrent saves could each believe they owned the day.

## Decision

1. **One item per student-day.** `ATTEND_DAY#<schoolId>#<date>#<studentId>` holds `policy`, `sections` (each section's status, reason, environment, `attendingSince`, own version), `ownerSectionId`, the `schoolDay` projection (status, weight, owner status, reason, environment) and a `version`.
   It is read strongly consistently and written conditioned on `version`. Ownership never comes from a GSI read.
2. **Owner (`daily_presence`).** The first section to mark the student attending owns the day. Attending = present, late, tardy (legacy alias of late), remote, half day, early departure. Ties break on the earliest `attendingSince`, then `sectionId`.
3. **Non-owner sections record their own event.** Amended 2026-12-14 (#1659, shipped in #1748): a later class's Present, Absent, Late or Excused is recorded, not refused. The school day stays with its owner while the owner still marks the student attending. A non-owner mark never changes the owner's status, reason, environment or weight. `ATTENDANCE_DAY_OWNED` was removed.
4. **`per_section_granular`.** No owner. The day is present when attended sections / recorded sections ≥ `granularPresenceThresholdPct`.
5. **One transaction per row.** Section mark (create if absent, else conditioned on the client's `expectedVersion`), day-state (conditioned on the version read), condition checks that the classroom is live and open and the roster row unchanged, the audit row and the mutation record. A lost race re-reads and re-applies, up to `MAX_ATTEMPTS` (3); past that the row answers `ATTENDANCE_CONTENDED`.
6. **Idempotency.** Each save carries a client `mutationId`. Same id + same payload replays the first outcome with no new audit or event. Same id + different payload answers `IDEMPOTENCY_CONFLICT`. Records live `MUTATION_RECORD_DAYS` (30) so an offline device can retry.
7. **Versions are per row.** A real change advances the section version and the day version once each. A no-op advances neither. A conflict answers `ATTENDANCE_VERSION_CONFLICT` with `currentVersion`.
8. **Policy or calendar outage refuses.** `ATTENDANCE_POLICY_UNAVAILABLE`. The write never falls back to granular.
9. **History is never rewritten.** A student-day with section marks but no day-state is seeded from those marks (`seedDayState`), every mark kept, the owner being the earliest attending mark. Multi-attending history from before the cutover is kept as is.
10. **Rollout.** `acadDayState` off → on per tenant; rollback is the flag. With the flag off the legacy path runs unchanged.

## Transition table (`daily_presence`)

Rows: the mutation from section S. Columns: the state of the day before it. "Owner" is the section that owns the day.

| Mutation by S | No marks | S is owner | Another section O owns the day | Marks, none attending |
|---|---|---|---|---|
| set attending (present/late/tardy/remote/half day/early departure) | S owns; day present, weight of S's status | S keeps the day; weight follows the new status; `attendingSince` kept | S's mark recorded; O keeps the day; day unchanged | S owns; day present |
| set absent | S's mark recorded; day absent | S stops attending; ownership moves to the next attending section (earliest `attendingSince`, then `sectionId`); none → day absent (or excused, see below) | recorded; O keeps the day; day unchanged | recorded; day absent |
| set excused | recorded; day excused | as "set absent"; with no attending mark left the day is excused when some mark is excused and none is absent | recorded; day unchanged | day excused when no mark is absent, else absent |
| late → excused, excused → late on S | — | as the two rows above | recorded; day unchanged | — |
| clear (stale `expectedVersion`) | no-op | `ATTENDANCE_VERSION_CONFLICT` with current version | `ATTENDANCE_VERSION_CONFLICT` | `ATTENDANCE_VERSION_CONFLICT` |
| clear (current version) | no-op, no version change | S's mark removed; ownership moves as above; no marks left → day item has no projection | S's mark removed; day unchanged | S's mark removed; projection recomputed |
| same payload again | no-op | no-op | no-op | no-op |

Weights (#1655): present, late, tardy, remote, early departure 1; half day 0.5; absent 0; excused 0 (counted as absent, classified `Excused Absence`).

## Race traces

**Concurrent first writes.** Sections A and B both save present for student X at 08:01:00.100 and 08:01:00.200. Both read day version 0. A commits first (day v1, owner A). B's transaction fails on `version = 0`; B re-reads v1, applies its mark (B recorded, owner stays A), commits v2. Result: owner A; both marks kept. The owner is the first attending mark to commit; once owned, the day is never displaced while its owner still attends.

**Non-owner Late versus owner clear.** A owns X. B saves late (reads v3) while A clears (reads v3). A commits first: A's mark removed; B's mark is not stored yet, so day v4 has no attending mark → absent. B's write fails on v3, re-reads v4, applies late → B becomes owner, day present weight 1, v5. Either commit order ends in the same state: B owns, present.

**Stale clear.** A teacher loaded X's mark at section version 2; a co-teacher changed it to version 3. The first teacher's clear carries `expectedVersion: 2` and answers `ATTENDANCE_VERSION_CONFLICT`, `currentVersion: 3`. Nothing is written: no audit, no event, no day change.

**Section closes mid-save.** The transaction carries a condition check that the section is live and open. A close committing first makes the save fail its condition; the re-read sees `status: closed` and the row answers `SECTION_CLOSED`. A save committing first is then part of the closed section's history.

**Retry after a timeout.** The client resends with the same `mutationId`. The mutation record from the first attempt exists, the payload hash matches, the first outcome is returned. If the first attempt never committed, there is no record and the row is applied once.

## Legacy and backfill

- Direct school-day writes (`POST /academics/attendance`, bulk, school-day resolution) are retired on the day-state path (#1660); the day is derived only from section marks.
- Pre-cutover student-days are seeded on first touch (read-repair); no bulk rewrite. The parity run (#1661) only deletes stale day-states. Records whose student or date has no valid membership are reported as anomalies by the monthly projection (#1670), never rewritten.
- Classification for reports: direct-only rows (no section mark) count as recorded days as stored; inconsistent derived rows and multi-attending history are counted from the stored school-day row; no section owner is fabricated.

## Cutover runbook (#1661)

`acadDayState` takes effect for a tenant only when the flag is `on` and the tenant's cutover gate (`ATTEND_CUTOVER`, `attendance-day/cutover-gate.ts`) is recorded. With the flag on and no gate, roll call stays on the legacy path and the service logs an error once per tenant.

While a tenant is on the legacy path, every save drops that student-day's day-state (conditioned on its version), so a day-state written during an earlier spell on the day-state path is never trusted after marks change; the next day-state save re-seeds it from the marks. Switching the flag off is therefore always a safe rollback, and partial progress is just day-states that are re-seeded when touched.

Order, test tenant first; a pilot tenant only with the owner's approval:

1. Dry run: `scripts/operations/attendance-day-state-parity.ts --tenant … --region … --policy …`. Counts only. `DAY_STATE_STALE` and `DRIFT` are unexplained; the legacy buckets (policy history, direct-only, direct with sections, resolved, sections with no day row, orphan derived, multi-attending) are kept as they are and listed for the record.
2. `DAY_STATE_STALE` > 0: run again with `--apply --confirm <tenant name>` (resumable with `--checkpoint`, throttled by `--max-writes-per-sec`). It deletes only stale day-states.
3. `DRIFT` > 0: investigate before going on with `--diagnose` (counts by stored and projected status, mark count, day-state, whether the row is older than its newest mark, school ordinal and month). `--apply` re-derives a DRIFT row only where both policies project the same status and no day-state owns the day, the same write a save would make, conditioned on the version and status read. On the test tenant the 105 such rows were May-June 2026 rows from the earlier derivation, which copied a mark's own status (late, remote) or kept an absence while another class had the student present; today's rule stores one of present, excused or absent. A production tenant's repair needs `--production` and the owner. A row derived under the other policy is `POLICY_HISTORY`, not drift: the school resolved to that policy when it was derived (before its own policy was set, or on a fallback to a default policy after a failed config read; attendance writes now refuse that read, or leave the row for the next save on the legacy path), and the next save re-derives it under the school's policy on either path.
4. A clean dry run: `--record-gate --confirm <tenant name>` reads every month fresh and records the gate only if both unexplained buckets are zero.
5. Set `acadDayState@tenant:<id>` to `on`. It takes effect within 30 seconds of the gate being recorded.
6. Rollback: set the flag `off` (or delete the gate record). Re-enabling later needs no new parity run, because legacy saves dropped every day-state they made stale; run one anyway if a save failed during that time.

## Consequences

- IEMIS and Ed-Fi daily counts read one status per student-day.
- Section exports keep every class's own Late, Absent and Excused events.
- Each saved row costs one transaction of up to five items.
