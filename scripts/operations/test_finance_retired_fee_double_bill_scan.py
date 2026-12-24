import inspect
import re
import unittest
from decimal import Decimal

import finance_retired_fee_double_bill_scan as s


def fee(fee_id, **over):
    return {"tenantId": "t", "entityType": "FEE_STRUCTURE", "schoolId": "sch", "feeStructureId": fee_id,
            "academicYear": "2083", "name": "Library", "feeType": "lab", "frequency": "monthly",
            "isActive": True, **over}


def invoice(number, fee_id, **over):
    return {"tenantId": "t", "entityType": "INVOICE", "schoolId": "sch", "studentId": "stu", "invoiceId": number,
            "invoiceNumber": number, "status": "issued", "billingPeriod": "Poush 2083",
            "lineItems": [{"feeStructureId": fee_id, "total": Decimal("500")}], **over}


def pairs(*rows):
    return s.analyse(list(rows))[("t", "sch")]


OLD, NEW = fee("old", isActive=False), fee("new", name=" library ")


class Analyse(unittest.TestCase):
    def test_lists_a_retired_fee_and_its_replacement_billed_for_one_period(self):
        found = pairs(OLD, NEW, invoice("1", "old"), invoice("2", "new", billingPeriod="poush  २०८३"))
        self.assertEqual([p["student"] for p in found], ["stu"])
        self.assertEqual(found[0]["amounts"], (Decimal("500"), Decimal("500")))

    def test_leaves_out_what_is_not_a_double_bill(self):
        first = invoice("1", "old")
        self.assertEqual(pairs(OLD, NEW, first, invoice("2", "new", billingPeriod="Magh 2083")), [])
        self.assertEqual(pairs(OLD, NEW, first, invoice("2", "new", status="cancelled")), [])
        self.assertEqual(pairs(OLD, NEW, first, invoice("2", "new", studentId="other")), [])
        self.assertEqual(pairs(OLD, fee("new", name="Library deposit"), first, invoice("2", "new")), [])
        self.assertEqual(pairs(fee("old"), NEW, first, invoice("2", "new")), [])

    def test_overlapping_days_and_once_a_year_fees_count(self):
        a = invoice("1", "old", billingPeriodRange="2026-12-16..2027-01-14")
        b = invoice("2", "new", billingPeriod="Term", billingPeriodRange="2027-01-01..2027-03-01")
        self.assertEqual(len(pairs(OLD, NEW, a, b)), 1)
        once = {"frequency": "one_time"}
        self.assertEqual(len(pairs(fee("old", isActive=False, **once), fee("new", **once), invoice("1", "old"),
                                   invoice("2", "new", billingPeriod="Magh 2083"))), 1)

    def test_prints_no_names(self):
        rows = [OLD, NEW, invoice("1", "old"), invoice("2", "new")]
        text = s.report(s.analyse(rows), {"requests": 1, "items_read": 4, "read_units": 0.5})
        self.assertNotIn("library", text.lower())
        self.assertIn("1 student(s), 1 pair(s)", text)

    def test_the_only_table_call_is_scan(self):
        self.assertEqual(set(re.findall(r"client\.(\w+)", inspect.getsource(s))), {"scan", })


if __name__ == "__main__":
    unittest.main()
