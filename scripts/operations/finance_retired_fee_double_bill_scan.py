#!/usr/bin/env python3
"""
Who was billed twice because a retired fee was re-created (PR #2612).

Lists each student holding two live invoices for the same period where one
line's fee is retired (or deleted) and the other line's fee has the same
school, year, name, type, frequency, grades and enrollment types. For a
one-time or annual fee, any two live invoices in the year count. A pair is a
candidate: the school decides whether the second charge was meant.

Read-only. The only table call is Scan, once through the finance table. Fee
names are read to match fees and are never printed. No student or family
names are read. Prints counts, amounts, invoice numbers and the first 8
characters of tenant, school and student ids. It repairs nothing.

  python3 finance_retired_fee_double_bill_scan.py --table edforge-finance-basic --region <region>
"""
import argparse
import re
import sys
import time
import unicodedata
from collections import defaultdict
from decimal import Decimal
from itertools import combinations

KINDS = ("FEE_STRUCTURE", "INVOICE")
FIELDS = (
    "tenantId", "entityType", "schoolId", "studentId", "feeStructureId", "academicYear", "name",
    "feeType", "frequency", "gradeLevels", "enrollmentTypes", "isActive", "deletedAt",
    "invoiceId", "invoiceNumber", "status", "amountPaid", "billingPeriod", "billingPeriodKey",
    "billingPeriodRange", "lineItems",
)
# The statuses the billing guard counts: everything but cancelled and written off.
LIVE = ("draft", "issued", "partially_paid", "overdue", "paid")
ONCE = ("one_time", "annual")
ZERO = Decimal("0")


def scan(client, table, deserialize, page_size=300, pause=0.2, sleep=time.sleep):
    """Every fee structure and invoice row, in one pass. Returns (rows, stats)."""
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


def period_of(inv):
    """The billing period as the billing guard compares it (billing-period.ts)."""
    if inv.get("billingPeriodKey"):
        return inv["billingPeriodKey"]
    label = unicodedata.normalize("NFKC", inv.get("billingPeriod") or "")
    label = re.sub("[\u200b-\u200d\u2060\ufeff]", "", label)
    label = re.sub("[\u0966-\u096f]", lambda m: str(ord(m.group()) - 0x0966), label)
    label = re.sub("[\u2010-\u2015\u2212]", "-", label)
    label = re.sub(r"\s*-\s*", "-", label)
    return re.sub(r"\s+", " ", label).strip().lower()


def same_period(a, b):
    if period_of(a) and period_of(a) == period_of(b):
        return True
    ra, rb = a.get("billingPeriodRange"), b.get("billingPeriodRange")
    if not ra or not rb:
        return False
    (a_start, a_end), (b_start, b_end) = ra.split(".."), rb.split("..")
    return a_start <= b_end and b_start <= a_end


def fee_key(fee):
    return (
        fee.get("schoolId"), fee.get("academicYear"),
        " ".join((fee.get("name") or "").lower().split()),
        fee.get("feeType"), fee.get("frequency"),
        tuple(sorted(set(fee.get("gradeLevels") or []))),
        tuple(sorted(set(fee.get("enrollmentTypes") or []))),
    )


def analyse(rows):
    """{(tenantId, schoolId): [pairs]}. Every school with an invoice is listed."""
    fees = {
        (r["tenantId"], r.get("feeStructureId")): r for r in rows if r.get("entityType") == "FEE_STRUCTURE"
    }
    by_student, schools = defaultdict(list), {}
    for r in rows:
        if r.get("entityType") != "INVOICE":
            continue
        schools.setdefault((r["tenantId"], r.get("schoolId")), [])
        if r.get("status") in LIVE:
            by_student[(r["tenantId"], r.get("schoolId"), r.get("studentId"))].append(r)

    def retired(fee):
        return bool(fee.get("deletedAt")) or not fee.get("isActive")

    for (tenant, school_id, student), invoices in by_student.items():
        invoices.sort(key=lambda i: i.get("invoiceNumber") or "")
        for a, b in combinations(invoices, 2):
            clashes = []
            for line_a in a.get("lineItems") or []:
                fee_a = fees.get((tenant, line_a.get("feeStructureId")))
                for line_b in b.get("lineItems") or []:
                    fee_b = fees.get((tenant, line_b.get("feeStructureId")))
                    if not fee_a or not fee_b or fee_a["feeStructureId"] == fee_b["feeStructureId"]:
                        continue
                    if not (retired(fee_a) or retired(fee_b)) or fee_key(fee_a) != fee_key(fee_b):
                        continue
                    if fee_a.get("frequency") not in ONCE and not same_period(a, b):
                        continue
                    clashes.append((Decimal(str(line_a.get("total") or 0)), Decimal(str(line_b.get("total") or 0))))
            if clashes:
                schools[(tenant, school_id)].append({
                    "student": student, "invoices": (a, b),
                    "amounts": (sum((c[0] for c in clashes), ZERO), sum((c[1] for c in clashes), ZERO)),
                })
    return schools


def report(schools, stats):
    lines = [
        "Read-only scan for fees billed twice after a retire. Nothing was changed.",
        f"Requests: {stats['requests']}, items read: {stats['items_read']}, read units: {stats['read_units']:g}",
    ]
    affected = 0
    for (tenant, school_id), pairs in sorted(schools.items(), key=lambda kv: (str(kv[0][0]), str(kv[0][1]))):
        if not pairs:
            continue
        affected += 1
        students = {p["student"] for p in pairs}
        lines.append(f"\nSchool {str(school_id)[:8]} (tenant {str(tenant)[:8]}): {len(students)} student(s), {len(pairs)} pair(s) of invoices")
        for p in pairs:
            sides = " and ".join(
                f"{inv.get('invoiceNumber')} ({inv.get('status')}, fee {amount}, invoice paid {inv.get('amountPaid') or 0})"
                for inv, amount in zip(p["invoices"], p["amounts"])
            )
            lines.append(f"  student {str(p['student'])[:8]}: {sides}")
    lines.append(f"\nSchools with invoices: {len(schools)}. Affected: {affected}.")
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
