# Switching on stored attendance days (`acadAttendanceDaySheets`)

With the switch on, the attendance reads use a stored copy of each school day while that day has not changed. Attendance itself is not moved or rewritten.

The switch is per workspace (tenant). A workspace with more than one school turns them all on together.

`scripts/operations/attendance-day-sheets.ts` fills the stored days ahead of time and checks them against the attendance rows. Its header has the full command. It works on one school per run.

## Before the first school

The release that writes date marks must be live. A day stored before then would not notice a later change.

A workspace on the test tenants' all-on list gets the switch with the release.

## Test workspace

1. `fill` (dry run): the count of days with attendance should be what you expect for the year.
2. `fill --apply`, from the first day of the school year.
3. `compare`: exit code 0, with every day under `MATCH`.
4. Turn the switch on for the test workspace.
5. Take, correct and reopen attendance on a past day, and see the change in the overview at once. Run `compare` again 15 minutes later.

## Real schools, one at a time

Each school needs its own yes from the owner, for reading its data and for the switch.

1. `fill` (dry run), then `fill --apply`, then `compare`.
2. Only when `compare` exits 0, turn the switch on for that workspace.
3. Run `compare` again the next day and a week later.

## Reading the result

| Line | Meaning | What to do |
|---|---|---|
| `DIFFERENT` | The app would show a stored day that disagrees with the rows | Turn the switch off, keep the output, find the cause. `fill --apply` then replaces the day |
| `MISSING`, `OUTDATED` | The app reads the rows for that day, so figures are right but slower | `fill --apply` |
| `TOO_NEW` | Changed in the last 15 minutes | Run again later |
| `TOO_LARGE` | Too many rows to store; the app reads the rows | Nothing |

The service also logs `attendance day sheet drift` when its own recheck finds a stored day that differs.

## Going back

Turning the switch off is enough: the reads use the rows again.

If the service code is rolled back, **turn the switch off first**. The older code changes attendance without marking the date. After the newer code is live again, run `fill --apply` and `compare` before turning the switch on.

## From GitHub

The `attendance-day-sheets` workflow does the steps above for every school of one tenant: a preview, then `fill`, `compare` and the switch, stopping if the compare is not clean, and comparing again after switching. Action `off` switches back. It stops on `TOO_LARGE` days too; handle those by hand. See `docs/operations/feature-switch-workflows.md`.
