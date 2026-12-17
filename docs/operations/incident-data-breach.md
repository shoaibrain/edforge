# Data incident runbook: suspected exposure, loss or wrong access

Status: proposal from the platform audit (#1868), 2026-12-17. It covers personal or
school data that may have been seen by someone who should not see it, changed
without authority, or lost. Outages without data impact follow the on-call
runbook instead.

This runbook gives no legal advice. What the law requires of a school, and of
EdForge as its processor, is the owner's call, with advice if needed.

## Roles

| Role | Who | Does |
|---|---|---|
| Decider | The owner (CEO) | Declares an incident, approves containment that touches production, approves every message to schools |
| Responder | Whoever found it (person or agent) | Records facts, preserves evidence, proposes containment; changes nothing in production without the decider |
| Scribe | An agent | Keeps the timeline in the incident record |

Agents never contact a school, a parent or an outside party, and never run a
production write, without the decider's explicit yes for that step.

## 1. First hour: confirm and contain

1. Open a RED item at P0 for the owner (constitution section 4). Give it a
   neutral title: "Data incident, details held".
2. Start the incident record in a private place, never a public issue or PR,
   with the time found, who found it, what was seen, and which schools may be
   affected.
3. Keep evidence before anything changes:
   - Note the log groups and the time window. The API Gateway access log
     expires after a week and service logs after a month, so export the
     relevant window before then. Finance logs are kept 7 years. The access
     log has no tenant or user; the service request line (`action: request`)
     carries both and joins to it on `apiRequestId`.
   - Note the request ids (`apiRequestId`) and correlation ids involved.
   - Note the affected item keys. Do not copy personal data into the record;
     keys and counts are enough.
4. Propose containment to the decider. Choose the smallest action that stops it:
   - Turn off the feature flag behind the path.
   - Revoke a user's sessions or disable a user in Cognito.
   - Throttle or remove one route.
   - Roll back the last deploy through the deploy ladder.

## 2. Within 24 hours: scope

- Which schools, which record types, how many people, which time window.
- How it happened: code path, IAM grant, misconfiguration or stolen credential.
- Whether it is still happening.
- Whether data was only read or also changed. Point-in-time recovery reaches back 35 days for changed rows.

## 3. Telling schools

- Each affected school is told by the owner, or with the owner's approval,
  directly and in plain words: what happened, what data, what EdForge has done,
  what the school may need to do (for example tell parents), and who to contact.
- Internal target: affected schools hear within 72 hours of the incident being
  confirmed, sooner if the data is sensitive (student health, family, finance).
  The school decides how to tell its parents and staff, since it is the controller.
- Unaffected schools are not told unless the owner decides otherwise.

## 4. After

- A short blameless write-up in the private record: timeline, cause, fix, and
  what stops it recurring.
- A sanitized one-line summary may go into `docs/deploys/INDEX.md` or the
  release ledger: "access gap, details held".
- Follow-up work is filed as normal issues with neutral titles.

## What never goes into shared places

Exploit details, the affected keys or names, tenant ids, account ids, ARNs and
email addresses (DR-021, DR-022). Public text says "access gap, details held".
