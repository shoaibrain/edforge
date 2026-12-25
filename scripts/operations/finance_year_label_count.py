#!/usr/bin/env python3
"""
How many bills carry something other than their year's name, and how many
students were billed the same annual or one-time fee twice.

A fee a family agreement priced and that was also billed as the standard fee
counts as billed twice. Counts only, per school (first 8 characters of its id).
No student or family names are read. Fee names are read to match fees and are
never printed, and no student or invoice ids are printed.

Read-only. The only table call is Scan: once through the finance table and once
through the identity table (academic years only). It repairs nothing.

  python3 finance_year_label_count.py --region <region> \\
      --finance-table edforge-finance-basic --identity-table edforge-identity-basic
"""
import argparse
import sys
import time
from collections import defaultdict

FINANCE_KINDS = ("FEE_STRUCTURE", "INVOICE")
FINANCE_FIELDS = (
    "tenantId", "entityType", "schoolId", "studentId", "feeStructureId", "academicYear", "academicYearId",
    "name", "feeType", "frequency", "gradeLevels", "enrollmentTypes", "versionParentId",
    "duplicateOfFeeStructureId", "invoiceId", "status", "lineItems",
)
YEAR_FIELDS = ("tenantId", "entityType", "entityKey", "schoolId", "yearId", "name", "shortName")
DEAD = ("cancelled", "written_off")
ONCE = ("one_time", "annual")


def scan(client, table, kinds, fields, deserialize, page_size=300, pause=0.2, sleep=time.sleep):
    """Every row of the given entity types, in one pass."""
    names = {f"#f{i}": f for i, f in enumerate(fields)}
    values = {f":k{i}": {"S": k} for i, k in enumerate(kinds)}
    args = {
        "TableName": table,
        "ProjectionExpression": ", ".join(names),
        "ExpressionAttributeNames": names,
        "FilterExpression": f"#f{fields.index('entityType')} IN ({', '.join(values)})",
        "ExpressionAttributeValues": values,
        "Limit": page_size,
    }
    rows = []
    while True:
        page = client.scan(**args)
        rows += [{k: deserialize(v) for k, v in item.items()} for item in page.get("Items", [])]
        if "LastEvaluatedKey" not in page:
            return rows
        args["ExclusiveStartKey"] = page["LastEvaluatedKey"]
        sleep(pause)


def norm(text):
    return (text or "").strip().lower()


def school_of(year):
    if year.get("schoolId"):
        return year["schoolId"]
    parts = str(year.get("entityKey") or "").split("#")
    return parts[1] if len(parts) > 1 and parts[0] == "SCHOOL" else None


def label_kind(label, years):
    """'name', 'id', 'short_name' or 'unknown', against one school's years."""
    if any(norm(y.get("name")) == norm(label) for y in years):
        return "name"
    if any(y.get("yearId") == label for y in years):
        return "id"
    if any(y.get("shortName") and norm(y["shortName"]) == norm(label) for y in years):
        return "short_name"
    return "unknown"


def fee_families(fees):
    """{(tenantId, feeStructureId): family root}: copies, versions and re-creations of one fee."""
    parent = {}

    def find(k):
        while parent.setdefault(k, k) != k:
            parent[k] = parent[parent[k]]
            k = parent[k]
        return k

    def union(a, b):
        parent[find(a)] = find(b)

    year_of_label = {
        (f["tenantId"], f.get("schoolId"), f.get("academicYear")): f["academicYearId"]
        for f in fees if f.get("academicYearId")
    }
    first = {}
    for f in fees:
        key = (f["tenantId"], f.get("feeStructureId"))
        find(key)
        for link in ("versionParentId", "duplicateOfFeeStructureId"):
            if f.get(link):
                union(key, (f["tenantId"], f[link]))
        label = (f["tenantId"], f.get("schoolId"), f.get("academicYear"))
        same = (
            f["tenantId"], f.get("schoolId"), f.get("academicYearId") or year_of_label.get(label) or f.get("academicYear"),
            " ".join(norm(f.get("name")).split()), f.get("feeType"), f.get("frequency"),
            tuple(sorted(set(f.get("gradeLevels") or []))), tuple(sorted(set(f.get("enrollmentTypes") or []))),
        )
        if same in first:
            union(key, first[same])
        else:
            first[same] = key
    return {k: find(k) for k in list(parent)}


def analyse(finance_rows, year_rows):
    """{(tenantId, schoolId): counts} for every school with an invoice."""
    years = defaultdict(list)
    for y in year_rows:
        years[(y["tenantId"], school_of(y))].append(y)
    fees = [r for r in finance_rows if r.get("entityType") == "FEE_STRUCTURE"]
    fee_by_id = {(f["tenantId"], f.get("feeStructureId")): f for f in fees}
    family = fee_families(fees)

    counts = {}
    billed = defaultdict(dict)  # (school, student, family, year) -> {invoiceId: stale label?}
    priced = defaultdict(dict)  # the same, for fees an agreement's line stands in for
    for inv in finance_rows:
        if inv.get("entityType") != "INVOICE":
            continue
        school = (inv["tenantId"], inv.get("schoolId"))
        c = counts.setdefault(school, {
            "invoices": 0, "id": 0, "short_name": 0, "unknown": 0, "live_not_name": 0,
            "students_twice": 0, "twice_cases": 0, "twice_cases_other_label": 0,
        })
        live = inv.get("status") not in DEAD
        kind = label_kind(inv.get("academicYear"), years[school])
        c["invoices"] += 1
        if kind != "name":
            c[kind] += 1
            c["live_not_name"] += 1 if live else 0
        if not live:
            continue
        for line in inv.get("lineItems") or []:
            charged = [(billed, line.get("feeStructureId"))] if line.get("total") else []
            if line.get("agreementId"):
                charged += [(priced, fid) for fid in line.get("suppressedFeeStructureIds") or []]
            for into, fid in charged:
                key = (inv["tenantId"], fid)
                fee = fee_by_id.get(key)
                if not fee or fee.get("frequency") not in ONCE:
                    continue
                # A fee record is one year's fee whatever the bill is labelled.
                year = None if fee.get("academicYearId") or fee.get("academicYear") else norm(inv.get("academicYear"))
                into[(school, inv.get("studentId"), family.get(key, key), year)][inv.get("invoiceId")] = kind != "name"

    students = defaultdict(set)
    for case, standard in billed.items():
        # An agreement may price one fee on several of its own bills; that is not twice.
        agreement = {i: stale for i, stale in priced.get(case, {}).items() if i not in standard}
        if len(standard) < 2 and not agreement:
            continue
        school, student = case[0], case[1]
        invoices = {**standard, **agreement}
        students[school].add(student)
        counts[school]["twice_cases"] += 1
        counts[school]["twice_cases_other_label"] += 1 if any(invoices.values()) else 0
    for school, found in students.items():
        counts[school]["students_twice"] = len(found)
    return counts


def report(counts):
    lines = ["Read-only count. Nothing was changed."]
    for (tenant, school), c in sorted(counts.items(), key=lambda kv: (str(kv[0][0]), str(kv[0][1]))):
        lines.append(
            f"\nSchool {str(school)[:8]} (tenant {str(tenant)[:8]}): {c['invoices']} bill(s)\n"
            f"  year is an id: {c['id']}, a short name: {c['short_name']}, an unknown name: {c['unknown']}"
            f" (not cancelled or written off: {c['live_not_name']})\n"
            f"  annual or one-time fee billed twice for a year: {c['students_twice']} student(s),"
            f" {c['twice_cases']} case(s), {c['twice_cases_other_label']} involving a bill without the year's name"
        )
    lines.append(f"\nSchools with bills: {len(counts)}.")
    return "\n".join(lines)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--region", required=True)
    parser.add_argument("--finance-table", required=True)
    parser.add_argument("--identity-table", required=True)
    args = parser.parse_args(argv)

    import boto3
    from boto3.dynamodb.types import TypeDeserializer

    client = boto3.client("dynamodb", region_name=args.region)
    deserialize = TypeDeserializer().deserialize
    finance = scan(client, args.finance_table, FINANCE_KINDS, FINANCE_FIELDS, deserialize)
    years = scan(client, args.identity_table, ("ACADEMIC_YEAR",), YEAR_FIELDS, deserialize)
    print(report(analyse(finance, years)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
