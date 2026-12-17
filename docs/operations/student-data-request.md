# Student data request: export and erase

Use this when a school asks for a copy of one student's data, or asks for it
to be removed. The school is the owner of the data; EdForge acts only on the
school's written request, and the owner approves every step that changes
production data.

## 1. Check the request

1. The request comes from the school's tenant admin or principal, in writing.
2. Record the date, the school, the student id and what is asked (copy, erase
   or both) in the private evidence record, not in GitHub.
3. Check for a legal hold on the student's documents. A held document is never
   erased.

## 2. Export (read-only)

```bash
mkdir -p /tmp/edforge-deploys
AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
  scripts/operations/student-data-export.ts --region <region> --tenant <tenantId> \
  --student <studentId> --out /tmp/edforge-deploys/<request>.json \
  --table academics=<academics table> --table finance=<finance table>
```

- It Queries the tenant's partition and never writes. Exit 3 means no student
  row was found: check the id before going on.
- The JSON holds the student row, enrolments, attendance, marks, documents'
  records, finance rows and the linked guardian contacts. It does not hold the
  document files: the school downloads those from the student's Documents tab.
- The file holds personal data. Hand it to the school over the agreed channel,
  then delete it. Never commit it, attach it to an issue, or paste it in chat.

## 3. Erase plan

The script prints a plan, one line per table, row type and action:

| Action | Meaning |
|---|---|
| `REDACT` | Clear the person's names, contact details and free text; keep ids, dates and amounts so reports and totals still add up. |
| `KEEP_FINANCE` | Finance rows are kept 7 years (finance decision D-12). |
| `KEEP_SHARED` | A guardian also linked to another student; unlink, don't clear. |

There is no erase mode in the script. An erase is a production write: the
owner decides it, on a plan reviewed by a second person, and it runs only
after the export has been handed over. Document files follow the documents
retention sweep (removed, then deleted after the recycle window).

## 4. Close

Tell the school what was exported or removed and what is kept and why
(finance for 7 years). The owner approves the message. Note the close date in
the evidence record.

## Not covered yet

- Guardian portal logins (Cognito users) are not exported or removed here.
- Analytics tables hold daily rows for 90 days and expire on their own.
