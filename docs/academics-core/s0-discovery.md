# S0 discovery and request triage

The audit used backend commit `f5b722c1` and frontend commit `c07bdfea`. Findings describe source behavior on the planned Core S13 tip. The deployment ledger recorded Core S10 as the latest completed deployment at kickoff.

## Requests

Each of #1246–#1267 has an item-by-item table with commit-pinned evidence. The tracker summary is on #1279 (comment 7020754719). Counts include the guardian-phone addendum, the neutral report route and individual lock and reconciliation checks.

| Confirmed | Partly implemented | Already done | New |
|---:|---:|---:|---:|
| 35 | 22 | 3 | 50 |

Propose closing the configuration change in #1261.4, the enrollment-count change in #1262.4 and the behavior confirmations in #1252. Keep ACAD-4.B08 as regression coverage. The gradebook limit affects bulk finalize as well as reads, and #1250.2 already affects the meaning of an exported value. Preserve existing page filling, return enrollment and guardian-directory masking when completing their associated capabilities.

## Additional integrity requests

All findings below are placed in ACAD-7.B09 (#1275). Each issue includes the operator impact, exact source lines, the Ed-Fi entity, the requested correction and a way to verify it. Identity-owned calendar and scheduling changes require coordination with their maintainers.

| Request | Impact |
|---|---|
| #1285 | Exam scores can lose the student association on write. |
| #1286 | Bulk exam score retries can miscount an earlier submission. |
| #1287 | Bulk score entry can reject an existing exam course. |
| #1288 | Promotion evaluation can mix grades and omit selected students. |
| #1289 | Promotion can overlook a terminal report card. |
| #1290 | Promotion can treat unavailable attendance as zero attendance. |
| #1291 | Promotion rules can appear absent when an active rule is on a later page. |
| #1292 | Changing the default bell schedule can leave two defaults. |
| #1293 | The current academic year can disappear beyond the first page. |
| #1294 | Calendar regeneration can miss school overrides from a later page. |
| #1295 | A default school calendar can be overlooked and created twice. |
| #1296 | Board exam listing can omit saved definitions. |
| #1297 | Flash I and II can fail to resolve a stored academic year. |

## Paths checked without a separate request

- **Result and report cards.** The production result-generation worker drains its exam-source queries (`server/lib/result-generation/lambda/result-batch/handler.ts:172–185`). Its enrollment join accommodates historical score rows with a missing student identity. The result-card list returns its cursor (`results/result-cards.service.ts:182–186`). Follow the score association and promotion-card issues above. POL-A4 still governs the official source for term results.
- **Timetable.** Section meeting days, effective teacher changes, room clashes and availability are already in #1264. The additional default bell-schedule issue concerns which existing timetable a school selects.
- **External exams.** The base contains a registration state machine and a module with deferred controllers (`external-exams/external-exams.module.ts:4–12`). Future BLE, SEE and NEB registration workflows have their own delivery plan. Board-exam catalogue paging is independently actionable.
- **IEMIS Flash I/II.** Enrollment, student and result-card readers in `server/lib/analytics/lambda/report-aggregator/reader.ts` advance continuation keys. Both returns depend on the academic-year resolver identified above. The issue concerns that resolver.

The audit is read-only. Occurrence rates and affected school records require separate operational evidence.
