# Child-location privacy design (#1935, C4.8)

Status: for independent review. Covers live bus tracking (driver's phone), boarding scans and guardian bus alerts, all behind `acadTransport` plus `acadBusTracking` (off by default). This is a design and engineering record, not legal advice; whether a school needs a local legal or school-board sign-off is the school's and the owner's call.

## What the feature knows

Three kinds of location data exist (the bus position, and two derived records that outlive it). Everything else (route, stops, roster) is ordinary school data.

| Data | Whose | Row | Kept |
|---|---|---|---|
| Bus position: latest GPS fix of the running trip, with its time and accuracy | The driver's phone, so the driver's own location while on a trip. It is also, by inference, where the children on that bus are | `TRANSPORT_LIVE#{school}#{route}` (one row per route) | Overwritten by each fix. Deleted when the trip ends. Table TTL removes it at most 4 hours after the trip started if the phone never ends it. Readers treat a trip older than 4 hours as ended, since TTL deletes late |
| Driver consent: yes or withdrawn, the text version, times | The driver | `TRANSPORT_LOC_CONSENT#{school}#{staff}` | Kept as the record of consent |
| Ride: when a child boarded and got off one trip (two times, no position) | The child | `TRANSPORT_RIDE#{school}#{trip}#{student}` | 90 days (TTL), then gone |
| Audit of boarding: `TRANSPORT_STUDENT_BOARDED` / `TRANSPORT_STUDENT_DROPPED` with the time, route and trip | The child | Academics audit rows | **Audit rows have no TTL today** (2 years proposed in `docs/operations/data-retention.md`). Longer than the 90-day ride rows, and it is the same facts. No coordinates |
| Alerts to guardians: near my stop, boarded, dropped | The child's guardians | In-app inbox rows through the messaging system | The messaging inbox rule (**400 days**), text only: a near-stop note names the route, the stop and the time, so the inbox is a record of when the bus was at a stop |

## Consent

- The driver shares only after saying yes to a named consent text (`bus-location-v1`), in their own session. Nobody can say yes for them: the route reads the caller's own staff record, never a staff id from the request.
- A consent to an older text version is not enough once the text changes.
- Withdrawing is one call. It ends the driver's running trips and deletes their live position at once, and is audited.
- No trip, no position: the phone's fixes are accepted only between the driver starting and ending a trip on a route they drive, and only from the trip's current driver. A mid-trip handover (new driver starts) is audited and stops the old phone's fixes from matching.
- Not a parent or child consent: guardians are not asked for anything, because nothing about them or their child's phone is collected. The child is located only as "on the bus", and only if the driver scans their card.

## Who can see what

| Reader | Live bus position | Ride times | Alerts |
|---|---|---|---|
| Guardian of a child assigned to that route | Yes, while a trip runs, that child's route only | Yes, own child | Yes (near stop, boarded, dropped) |
| Guardian the school marked `contactRestricted` | **No** | **No** | **No**, and the whole bus view is withheld (not even route and stops, since the pickup stop shows where the child is every day). Added in this PR: before it, only alerts were suppressed. An unreadable student row counts as restricted (fail closed) |
| The child (student login) | Same as a guardian of that child | Same | None |
| School-wide staff with `transport:view` | Yes, every route of the school (`/live`) | Yes | None |
| Teachers (class scope) | **No**: route and stops, trip is null | Yes, the two times | None |
| Another school, another tenant | No (every read is tenant- and school-scoped; cross-tenant probe) | No | No |
| Driver | Own trip only | Own scans | None |
| EdForge operators | Not in any dashboard; reachable only by direct table access under the operator's access rules | | |

Reasoning for the two non-obvious calls (decided by the implementing agent under the owner's delegation of product calls; the independent review below checks them):
- Teachers get no position: a class teacher has no task that needs where the bus, and so its driver, is right now. Fewer readers is less exposure.
- A contact-restricted guardian gets no bus view: the flag exists for custody and safety situations. Where the child is right now is the most sensitive thing this feature holds, so it follows the stricter reading of the flag. Cost: a restricted guardian who is in fact entitled to see the bus must be un-restricted by the school. Teachers still see route, stops and ride times; that is class business, not a position.

## What is never stored

- No coordinate history. There is no trail, no past trips' positions, no breadcrumb list. Each fix overwrites the last. (Boarding times and stop-arrival notes are kept; see Retention.)
- No coordinates in audit rows, alerts, ride rows, logs or analytics. Audit records that a trip started, ended or was handed over, and the boarding events above, never coordinates.
- No device identifiers or phone numbers in these rows.
- No position of a child's own device: the child is never located, only scanned onto and off a bus.
- No route-wide "who was near whom" data, and no data on guardians' own movements.
- No push or WhatsApp copy of a position: alerts name the route, the stop or the child, never coordinates (and not built to carry them).

## Retention, including the part that is not obvious

- Live fix: gone at trip end, at most 4 hours otherwise (TTL, plus the 4-hour reader cut-off).
- Ride rows: 90 days. Enough for a guardian's question about a term's trips.
- **Derived records outlive that.** The boarded and dropped events are also in audit rows (no TTL today, 2 years proposed), and guardian alerts sit in the inbox for 400 days with the stop and time. So the accurate statement is: there is no *coordinate* history, but there is a record of when each child boarded and got off and when the bus reached their stop, for up to the audit and inbox periods. Open decision for the owner: shorten these (an audit TTL, a shorter inbox TTL for `transport.bus_alert`) or accept and state it in the privacy notice. Until decided, the doc and the notice must say 400 days and the audit period, not 90.
- **Backups:** every DynamoDB table has point-in-time recovery for 35 days (`docs/operations/data-retention.md`). That is a restore feature, not a query path, but it means an overwritten or expired position can in principle be restored for up to 35 days by an operator with restore rights. It is the one place a position outlives the rules above. Accepted for V1 (it is the table-wide recovery guarantee); a restored copy must be dropped under the restore drill. Open item: say so in the school's privacy notice.
- Logs: the transport code logs ids and error text only; no coordinates are logged. Tenant API access logs keep no caller IP or user and no request body, and service logs expire after 1 month. No request-body logger was found in the shared auth libs or the academics common code (checked; not a runtime proof).
- Leaving the platform: school offboarding deletes the school's partition, which removes these rows.

## Abuse and failure cases considered

- A stolen or shared driver login: positions are accepted only for the route's driver and only on a running trip; a withdrawn consent stops it.
- A phone that never ends a trip: 4-hour TTL, and readers cut the trip off at 4 hours.
- A stale or jumping fix: readers get a `stale` flag; implausible or old fixes are dropped (newest usable fix only).
- A guardian guessing another child's id: 404 `STUDENT_NOT_FOUND` through the student-scope check.
- Alerts for a restricted guardian or a child who did not board: restricted guardians get none and see no bus view; "near my stop" only goes to a child's linked guardians for that stop.

## Not covered here (follow-ups, owner or frontend)

- The driver app's consent screen and the operating-system location permission are frontend work; the backend refuses a trip without a current consent either way.
- The school's privacy notice text (it should state the 35-day backup point above).
- Frontend must not cache or persist a position past the screen.

## Review checklist for the independent reviewer

1. Is any position (or anything derived from one) written anywhere except the single `TRANSPORT_LIVE` row?
2. Can any reader outside the table above get a position (routes, errors, alerts, audit, logs)?
3. Does withdrawal really delete the live row and end the trips, and can a consent be given for someone else?
4. Is the `contactRestricted` rule applied on every read path that carries a position, ride time or stop (the student bus read; the school-wide `/live` is staff only)?
5. Is the retention table true (TTL attributes, reader cut-off, 90-day ride rows, audit rows, 400-day inbox rows)?
