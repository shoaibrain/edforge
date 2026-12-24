"""python3 -m unittest scripts/operations/test_finance_cancel_exposure_scan.py"""
import os
import re
import sys
import unittest
from decimal import Decimal

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import finance_cancel_exposure_scan as scan_mod  # noqa: E402

T, S = "tenant-aaaaaaaa", "school-bbbbbbbb"


def inv(i, **over):
    return {"tenantId": T, "entityType": "INVOICE", "invoiceId": i, "schoolId": S, "studentId": f"u-{i}",
            "status": "cancelled", "grandTotal": 1000, "amountPaid": 0, "amountDue": 1000,
            "statusHistory": [{"from": "issued", "to": "cancelled", "changedAt": "2026-09-01T00:00:00Z"}], **over}


def entry(acc, kind, ref, debit=0, credit=0):
    return {"tenantId": T, "entityType": "LEDGER_ENTRY", "studentAccountId": acc, "entryType": kind,
            "referenceId": ref, "debit": Decimal(debit), "credit": Decimal(credit)}


def account(acc, total_paid):
    return {"tenantId": T, "entityType": "BILLING_ACCOUNT", "accountId": acc, "schoolId": S,
            "studentId": f"u-{acc}", "totalPaid": Decimal(total_paid)}


def findings(rows):
    return scan_mod.analyse(rows)[(T, S)]


class Faults(unittest.TestCase):
    def test_cancelled_bill_never_reversed_is_counted_and_a_reversed_or_unposted_one_is_not(self):
        f = findings([
            inv("open"), entry("a", "invoice", "open", debit=1000),
            inv("fixed", amountDue=0), entry("b", "invoice", "fixed", debit=1000), entry("b", "adjustment", "fixed", debit=-1000),
            inv("draft"),
            inv("zeroed", amountPaid=400, amountDue=0), entry("c", "invoice", "zeroed", debit=1000),
        ])
        self.assertEqual([x["amount"] for x in f["still_charged"]], [1000])
        self.assertEqual([x["amount"] for x in f["not_reversed_zero_due"]], [600])
        self.assertEqual(f["reopened"], [])

    def test_bill_reopened_by_a_void_is_one_whose_history_says_cancelled_but_is_live(self):
        f = findings([
            inv("re", status="issued", amountDue=900, amountPaid=100),
            inv("plain", status="issued", statusHistory=[{"from": "draft", "to": "issued"}]),
        ])
        self.assertEqual([(x["amount"], x["paid"]) for x in f["reopened"]], [(900, 100)])

    def test_total_paid_left_high_by_an_old_void_or_refund_but_not_by_a_new_one(self):
        pay = {"tenantId": T, "entityType": "PAYMENT", "paymentId": "p1", "schoolId": S}
        rows = [
            pay,
            account("old", 500), entry("old", "payment", "p1", credit=500), entry("old", "adjustment", "p1", debit=500),
            account("refunded", 500), entry("refunded", "payment", "p1", credit=500), entry("refunded", "refund", "r1", debit=200),
            account("new", 0), entry("new", "payment", "p1", credit=500), entry("new", "adjustment", "p1", credit=-500),
            account("corrected", 0), entry("corrected", "payment", "p1", credit=500), entry("corrected", "adjustment", "p1", debit=500),
        ]
        self.assertEqual(sorted(x["amount"] for x in findings(rows)["total_paid_high"]), [200, 500])

    def test_report_holds_counts_amounts_and_short_ids_only(self):
        rows = [inv("open", invoiceNumber="INV-SECRET", studentName="Someone"), entry("a", "invoice", "open", debit=1000),
                dict(inv("later", statusHistory=[{"to": "cancelled", "changedAt": "2026-10-01"}]), schoolId="school-cccccccc"),
                entry("a", "invoice", "later", debit=1000)]
        text = scan_mod.report(scan_mod.analyse(rows), {"requests": 1, "items_read": 4, "read_units": 0.5})
        self.assertIn("Cancelled bills still charged: 1, amount 1000, latest cancel 2026-09-01, after 2026-09-25: 0", text)
        self.assertIn("after 2026-09-25: 1", text)
        self.assertIn("Affected: 2.", text)
        for leak in ("INV-SECRET", "Someone", "u-open", T, S):
            self.assertNotIn(leak, text)


class ReadOnly(unittest.TestCase):
    def test_reads_every_page_with_scan_only_and_asks_for_no_names(self):
        calls = []

        class Client:
            def scan(self, **kw):
                calls.append(dict(kw))
                page = {"Items": [{"tenantId": {"S": T}}], "ScannedCount": 1, "ConsumedCapacity": {"CapacityUnits": 0.5}}
                return page if "ExclusiveStartKey" in kw else {**page, "LastEvaluatedKey": {"k": {"S": "1"}}}

        pauses = []
        rows, stats = scan_mod.scan(Client(), "t", lambda v: v["S"], sleep=pauses.append)
        self.assertEqual((len(rows), stats["requests"], stats["read_units"], pauses), (2, 2, 1.0, [0.2]))
        self.assertNotIn("studentName", calls[0]["ExpressionAttributeNames"].values())
        self.assertNotIn("description", calls[0]["ExpressionAttributeNames"].values())

    def test_the_source_calls_no_other_table_operation(self):
        source = open(scan_mod.__file__).read()
        self.assertEqual(set(re.findall(r"client\.(\w+)\(", source)), {"scan"})
        for write in ("put_item", "update_item", "delete_item", "batch_write_item", "transact_write_items", "execute_statement"):
            self.assertNotIn(write, source)


if __name__ == "__main__":
    unittest.main()
