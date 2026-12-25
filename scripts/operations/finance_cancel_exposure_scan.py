#!/usr/bin/env python3
"""
#507: which schools still carry the faults fixed on 25 Sep 2026 (#502).

  1. a cancelled or written-off bill whose charge was never reversed
  2. a cancelled bill that voiding a payment reopened
  3. an account whose "total paid" still counts a voided or refunded payment

Read-only. The only table call is Scan, once through the finance table, with
a projection that leaves out names, descriptions and references to people
other than ids. Prints counts and amounts per school; a tenant or school is
shown as the first 8 characters of its id. It repairs nothing.

  python3 finance_cancel_exposure_scan.py --table edforge-finance-basic --region <region>
"""
import argparse
import sys
import time
from collections import defaultdict
from decimal import Decimal

FIXED_ON = "2026-09-25"
DEAD = ("cancelled", "written_off")
KINDS = ("BILLING_ACCOUNT", "INVOICE", "LEDGER_ENTRY", "PAYMENT")
FIELDS = (
    "tenantId", "entityType", "schoolId", "studentId", "accountId", "studentAccountId",
    "invoiceId", "paymentId", "status", "grandTotal", "amountPaid", "amountDue",
    "amountCredited", "totalPaid", "entryType", "referenceId", "debit", "credit",
    "statusHistory",
)
ZERO = Decimal("0")


def scan(client, table, deserialize, page_size=300, pause=0.2, sleep=time.sleep):
    """Every row of the four kinds, in one pass. Returns (rows, stats)."""
    names = {f"#f{i}": f for i, f in enumerate(FIELDS)}
    kinds = {f":k{i}": {"S": k} for i, k in enumerate(KINDS)}
    args = {
        "TableName": table,
        "ProjectionExpression": ", ".join(names),
        "ExpressionAttributeNames": names,
        "FilterExpression": f"#f{FIELDS.index('entityType')} IN ({', '.join(kinds)})",
        "ExpressionAttributeValues": kinds,
        "Limit": page_size,
        "ReturnConsumedCapacity": "TOTAL",
    }
    rows, stats = [], {"requests": 0, "items_read": 0, "read_units": 0.0}
    while True:
        page = client.scan(**args)
        stats["requests"] += 1
        stats["items_read"] += page.get("ScannedCount", 0)
        stats["read_units"] += float(page.get("ConsumedCapacity", {}).get("CapacityUnits", 0))
        rows += [{k: deserialize(v) for k, v in item.items()} for item in page.get("Items", [])]
        if "LastEvaluatedKey" not in page:
            return rows, stats
        args["ExclusiveStartKey"] = page["LastEvaluatedKey"]
        sleep(pause)


def num(row, field):
    return Decimal(str(row.get(field) or 0))


def analyse(rows):
    """{(tenantId, schoolId): findings}. Every school with a finance row is listed."""
    by_kind = defaultdict(list)
    for r in rows:
        by_kind[(r["tenantId"], r["entityType"])].append(r)

    schools = {}

    def school(tenant, school_id):
        return schools.setdefault((tenant, school_id), {
            "still_charged": [], "not_reversed_zero_due": [], "reopened": [],
            "total_paid_high": [], "accounts": set(),
        })

    for tenant in {t for t, _ in by_kind}:
        accounts = by_kind[(tenant, "BILLING_ACCOUNT")]
        ledger = by_kind[(tenant, "LEDGER_ENTRY")]
        payment_ids = {p.get("paymentId") for p in by_kind[(tenant, "PAYMENT")]}
        posted = {e.get("referenceId") for e in ledger if e.get("entryType") == "invoice"}
        reversed_ids = {
            e.get("referenceId") for e in ledger
            if e.get("entryType") in ("adjustment", "write_off") and num(e, "debit") < 0
        }

        for inv in by_kind[(tenant, "INVOICE")]:
            s = school(tenant, inv.get("schoolId"))
            ended = [h.get("changedAt", "") for h in inv.get("statusHistory") or [] if h.get("to") in DEAD]
            key = inv.get("studentId")
            if inv.get("status") in DEAD:
                if inv.get("invoiceId") not in posted or inv.get("invoiceId") in reversed_ids:
                    continue
                due = num(inv, "amountDue")
                owed = max(ZERO, num(inv, "grandTotal") - num(inv, "amountPaid") - num(inv, "amountCredited"))
                if due > 0:
                    s["still_charged"].append({"amount": due, "when": max(ended, default="")})
                    s["accounts"].add(key)
                elif owed > 0:
                    s["not_reversed_zero_due"].append({"amount": owed, "when": max(ended, default="")})
                    s["accounts"].add(key)
            elif ended:
                # No status change leads out of cancelled or written off, so only the void fault does this.
                s["reopened"].append({"amount": num(inv, "amountDue"), "paid": num(inv, "amountPaid"), "when": max(ended)})
                s["accounts"].add(key)

        # Before the fix a void or refund wrote a positive debit, which left totalPaid (the sum of credits) alone.
        old_debits, credits = defaultdict(lambda: ZERO), defaultdict(lambda: ZERO)
        for e in ledger:
            acc = e.get("studentAccountId")
            credits[acc] += num(e, "credit")
            old_void = e.get("entryType") == "adjustment" and e.get("referenceId") in payment_ids
            if num(e, "debit") > 0 and (old_void or e.get("entryType") == "refund"):
                old_debits[acc] += num(e, "debit")
        for a in accounts:
            s = school(tenant, a.get("schoolId"))
            old = old_debits.get(a.get("accountId"), ZERO)
            high = min(old, num(a, "totalPaid") - (credits.get(a.get("accountId"), ZERO) - old))
            if high > 0:
                s["total_paid_high"].append({"amount": high})
                s["accounts"].add(a.get("studentId"))
    return schools


def total(found, field="amount"):
    return sum((f[field] for f in found), ZERO)


def report(schools, stats):
    lines = [
        "Read-only scan for #507. Nothing was changed.",
        f"Requests: {stats['requests']}, items read: {stats['items_read']}, read units: {stats['read_units']:g}",
    ]
    affected = 0
    for (tenant, school_id), f in sorted(schools.items(), key=lambda kv: (str(kv[0][0]), str(kv[0][1]))):
        if not f["accounts"]:
            continue
        affected += 1
        lines.append(f"\nSchool {str(school_id)[:8]} (tenant {str(tenant)[:8]}): {len(f['accounts'])} student account(s) affected")
        for field, label in (("still_charged", "Cancelled bills still charged"),
                             ("not_reversed_zero_due", "Cancelled, shows 0 due, never reversed")):
            found = f[field]
            after = sum(1 for x in found if x["when"][:10] > FIXED_ON)
            latest = max((x["when"][:10] for x in found), default="") or "-"
            lines.append(f"  {label}: {len(found)}, amount {total(found)}, latest cancel {latest}, after {FIXED_ON}: {after}")
        lines.append(f"  Cancelled bills reopened by a void: {len(f['reopened'])}, charged {total(f['reopened'])}, paid since {total(f['reopened'], 'paid')}")
        lines.append(f"  Accounts with total paid too high: {len(f['total_paid_high'])}, by {total(f['total_paid_high'])}")
    lines.append(f"\nSchools with finance records: {len(schools)}. Affected: {affected}.")
    return "\n".join(lines)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--table", required=True)
    parser.add_argument("--region", required=True)
    args = parser.parse_args(argv)

    import boto3
    from boto3.dynamodb.types import TypeDeserializer

    rows, stats = scan(boto3.client("dynamodb", region_name=args.region), args.table, TypeDeserializer().deserialize)
    print(report(analyse(rows), stats))
    return 0


if __name__ == "__main__":
    sys.exit(main())
