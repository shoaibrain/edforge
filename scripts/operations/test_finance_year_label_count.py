import unittest

from finance_year_label_count import analyse, report

YEAR = {"tenantId": "t", "schoolId": "s", "yearId": "y-1", "name": "2083-academic-year"}


def fee(fid, **over):
    return {"tenantId": "t", "entityType": "FEE_STRUCTURE", "schoolId": "s", "feeStructureId": fid,
            "academicYear": "2083", "academicYearId": "y-1", "name": "Annual", "feeType": "annual",
            "frequency": "annual", **over}


def bill(iid, label, fid="a", **over):
    return {"tenantId": "t", "entityType": "INVOICE", "schoolId": "s", "studentId": "kid", "invoiceId": iid,
            "academicYear": label, "status": "issued", "lineItems": [{"feeStructureId": fid, "total": 100}], **over}


class Count(unittest.TestCase):
    def test_labels_and_a_fee_billed_twice_across_a_rename(self):
        rows = [fee("a"), fee("b", academicYear="2083-academic-year", isActive=True),
                bill("1", "y-1"), bill("2", "2083-academic-year", "b"), bill("3", "2083", status="cancelled")]

        c = analyse(rows, [YEAR])[("t", "s")]

        self.assertEqual((c["invoices"], c["id"], c["unknown"], c["live_not_name"]), (3, 1, 1, 1))
        self.assertEqual((c["students_twice"], c["twice_cases"], c["twice_cases_other_label"]), (1, 1, 1))

    def test_an_old_fee_without_a_year_id_billed_twice_under_two_labels(self):
        old = fee("a", academicYearId=None, academicYear="2083-academic-year")

        c = analyse([old, bill("1", "y-1"), bill("2", "2083-academic-year")], [YEAR])[("t", "s")]

        self.assertEqual((c["students_twice"], c["twice_cases"]), (1, 1))

    def test_a_fee_priced_by_an_agreement_and_billed_as_standard_is_twice(self):
        covered = {"agreementId": "ag", "total": 80, "suppressedFeeStructureIds": ["a"]}
        rows = [fee("a"), bill("1", "2083-academic-year"), bill("2", "2083-academic-year", lineItems=[covered])]

        c = analyse(rows, [YEAR])[("t", "s")]

        self.assertEqual((c["students_twice"], c["twice_cases"]), (1, 1))

    def test_a_fee_an_agreement_prices_on_two_of_its_bills_is_not_twice(self):
        covered = {"agreementId": "ag", "total": 80, "suppressedFeeStructureIds": ["a"]}
        rows = [fee("a"), bill("1", "2083-academic-year", lineItems=[covered]),
                bill("2", "2083-academic-year", lineItems=[covered])]

        self.assertEqual(analyse(rows, [YEAR])[("t", "s")]["students_twice"], 0)

    def test_monthly_fees_and_single_bills_are_not_counted(self):
        rows = [fee("m", frequency="monthly"), fee("a"), bill("1", "2083-academic-year", "m"),
                bill("2", "2083-academic-year", "m"), bill("3", "2083-academic-year")]

        self.assertEqual(analyse(rows, [YEAR])[("t", "s")]["students_twice"], 0)

    def test_the_report_prints_no_student_or_invoice_id(self):
        text = report(analyse([fee("a"), bill("inv-secret", "y-1"), bill("inv-other", "y-1")], [YEAR]))

        self.assertNotIn("kid", text)
        self.assertNotIn("inv-", text)


if __name__ == "__main__":
    unittest.main()
