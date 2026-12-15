import {
  ageBucketOf,
  billedAmountOf,
  collectionRateOf,
  isBilled,
  isOpen,
  isOverdueOn,
} from './finance-definitions';

type FixtureBill = {
  status: string;
  grandTotal?: number;
  amountCredited?: number;
  amountPaid?: number;
  amountDue?: number;
  dueDate?: string;
};

describe('isBilled', () => {
  const cases: Array<[string, boolean]> = [
    ['draft', false],
    ['issued', true],
    ['partially_paid', true],
    ['paid', true],
    ['overdue', true],
    ['cancelled', false],
    ['written_off', true],
  ];

  it.each(cases)('%s -> %s', (status, expected) => {
    expect(isBilled({ status })).toBe(expected);
  });
});

describe('billedAmountOf', () => {
  it('nets amountCredited from grandTotal for billed bills', () => {
    expect(billedAmountOf({ status: 'issued', grandTotal: 1000, amountCredited: 250 })).toBe(750);
    expect(billedAmountOf({ status: 'partially_paid', grandTotal: 1200, amountCredited: 200 })).toBe(1000);
    expect(billedAmountOf({ status: 'paid', grandTotal: 800, amountCredited: 0 })).toBe(800);
    expect(billedAmountOf({ status: 'overdue', grandTotal: 900, amountCredited: 100 })).toBe(800);
    expect(billedAmountOf({ status: 'issued', grandTotal: 1000 })).toBe(1000);
  });

  it('bills a written-off bill only for what was paid on it', () => {
    expect(billedAmountOf({ status: 'written_off', grandTotal: 4100, amountPaid: 2050, amountCredited: 0 })).toBe(2050);
  });

  it.each(['draft', 'cancelled'])(
    'returns 0 for non-billed status %s',
    (status) => {
      expect(
        billedAmountOf({ status, grandTotal: 1000, amountCredited: 250 })
      ).toBe(0);
    }
  );
});

describe('isOpen', () => {
  it.each(['issued', 'partially_paid', 'overdue'])(
    'is open for %s with amountDue > 0',
    (status) => {
      expect(isOpen({ status, amountDue: 10 })).toBe(true);
    }
  );

  it.each(['issued', 'partially_paid', 'overdue'])(
    'is not open for %s with amountDue 0',
    (status) => {
      expect(isOpen({ status, amountDue: 0 })).toBe(false);
    }
  );

  it.each(['draft', 'paid', 'cancelled', 'written_off'])(
    'is not open for non-open status %s even with amountDue > 0',
    (status) => {
      expect(isOpen({ status, amountDue: 100 })).toBe(false);
    }
  );

  it('treats a paid-up issued bill as not open', () => {
    expect(isOpen({ status: 'issued', amountDue: 0 })).toBe(false);
  });
});

describe('isOverdueOn', () => {
  const today = '2026-12-14';

  it('is not overdue when dueDate equals today', () => {
    expect(
      isOverdueOn({ status: 'issued', amountDue: 100, dueDate: '2026-12-14' }, today)
    ).toBe(false);
  });

  it('is overdue when dueDate is the day before today', () => {
    expect(
      isOverdueOn({ status: 'issued', amountDue: 100, dueDate: '2026-12-13' }, today)
    ).toBe(true);
  });

  it('compares a dueDate with a time part by its first 10 characters', () => {
    expect(
      isOverdueOn(
        { status: 'issued', amountDue: 100, dueDate: '2026-12-13T18:15:00Z' },
        today
      )
    ).toBe(true);

    expect(
      isOverdueOn(
        { status: 'issued', amountDue: 100, dueDate: '2026-12-14T18:15:00Z' },
        today
      )
    ).toBe(false);
  });

  it('is not overdue when the bill is not open', () => {
    expect(
      isOverdueOn({ status: 'paid', amountDue: 0, dueDate: '2026-12-13' }, today)
    ).toBe(false);

    expect(
      isOverdueOn({ status: 'issued', amountDue: 0, dueDate: '2026-12-13' }, today)
    ).toBe(false);

    expect(isOverdueOn({ status: 'issued', amountDue: 100 }, today)).toBe(false);
  });
});

describe('ageBucketOf', () => {
  const cases: Array<[number, string | undefined]> = [
    [0, undefined],
    [1, 'd1_30'],
    [30, 'd1_30'],
    [31, 'd31_60'],
    [60, 'd31_60'],
    [61, 'd61_90'],
    [90, 'd61_90'],
    [91, 'd90plus'],
    [400, 'd90plus'],
  ];

  it.each(cases)('%i days -> %s', (daysLate, expected) => {
    expect(ageBucketOf(daysLate)).toBe(expected);
  });
});

describe('collectionRateOf', () => {
  const cases: Array<[number, number, number | null]> = [
    [0, 0, null],
    [500, 0, null],
    [250, 1000, 25],
    [1, 3, 33.33],
  ];

  it.each(cases)('(%i, %i) -> %s', (collectedOnBills, billed, expected) => {
    expect(collectionRateOf(collectedOnBills, billed)).toBe(expected);
  });
});

describe('golden fixture', () => {
  const today = '2026-12-14';

  const bills: FixtureBill[] = [
    { status: 'draft', grandTotal: 500 },
    {
      status: 'issued',
      grandTotal: 1000,
      amountDue: 1000,
      dueDate: '2026-12-20',
    },
    {
      status: 'partially_paid',
      grandTotal: 1200,
      amountCredited: 200,
      amountPaid: 400,
      amountDue: 600,
      dueDate: '2026-10-01',
    },
    {
      status: 'paid',
      grandTotal: 800,
      amountPaid: 800,
      amountDue: 0,
    },
    {
      status: 'overdue',
      grandTotal: 900,
      amountDue: 900,
      dueDate: '2026-08-01',
    },
    { status: 'cancelled', grandTotal: 300 },
  ];

  const daysLateBetween = (dueDate: string, todayDate: string): number => {
    const dueUtc = Date.UTC(
      Number(dueDate.slice(0, 4)),
      Number(dueDate.slice(5, 7)) - 1,
      Number(dueDate.slice(8, 10))
    );
    const todayUtc = Date.UTC(
      Number(todayDate.slice(0, 4)),
      Number(todayDate.slice(5, 7)) - 1,
      Number(todayDate.slice(8, 10))
    );

    return Math.round((todayUtc - dueUtc) / 86_400_000);
  };

  it('computes total billed via billedAmountOf as 3700', () => {
    const totalBilled = bills.reduce(
      (sum, bill) => sum + billedAmountOf(bill),
      0
    );

    expect(totalBilled).toBe(3700);
  });

  it('computes collected on billed bills as 1200 and collection rate as 32.43', () => {
    const totalBilled = bills.reduce(
      (sum, bill) => sum + billedAmountOf(bill),
      0
    );
    const collectedOnBills = bills
      .filter((bill) => isBilled(bill))
      .reduce((sum, bill) => sum + (bill.amountPaid ?? 0), 0);

    expect(collectedOnBills).toBe(1200);
    expect(collectionRateOf(collectedOnBills, totalBilled)).toBe(32.43);
  });

  it('computes overdue amount as 1500', () => {
    const overdueAmount = bills
      .filter((bill) => isOverdueOn(bill, today))
      .reduce((sum, bill) => sum + (bill.amountDue ?? 0), 0);

    expect(overdueAmount).toBe(1500);
  });

  it('assigns age buckets from days late computed with Date.UTC differences', () => {
    const partiallyPaid = bills.find((bill) => bill.status === 'partially_paid');
    const overdue = bills.find((bill) => bill.status === 'overdue');

    expect(partiallyPaid).toBeDefined();
    expect(overdue).toBeDefined();

    const partiallyPaidDaysLate = daysLateBetween(partiallyPaid!.dueDate!, today);
    const overdueDaysLate = daysLateBetween(overdue!.dueDate!, today);

    expect(partiallyPaidDaysLate).toBe(74);
    expect(ageBucketOf(partiallyPaidDaysLate)).toBe('d61_90');

    expect(overdueDaysLate).toBe(135);
    expect(ageBucketOf(overdueDaysLate)).toBe('d90plus');
  });
});