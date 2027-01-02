import { CardCheckService, activeCardKey, cardNumberOf } from './card-check.service';

const SCHOOL = 'aaaaaaaa-0000-4000-8000-000000000001';
const S1 = 'bbbbbbbb-0000-4000-8000-000000000001';
const S2 = 'bbbbbbbb-0000-4000-8000-000000000002';
const ctx: any = { tenantId: 't1', userId: 'u1', jwtToken: 'j' };
const batch = { kind: 'student_id_card' as const, schoolId: SCHOOL, schoolName: 'Alder Ridge School', issuedOn: '2026-12-23', validUntil: '2027-06-15' };

function build(opts: { flag?: boolean; verifyOn?: boolean; previous?: Array<{ entityKey: string; paperId: string; contentHash?: string }>; failPut?: boolean } = {}) {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: opts.flag === false ? {} : { acadPaperCheckCodes: 'enforce' } });
  const ddb: any = {
    batchGetItems: jest.fn(async () => opts.previous ?? []),
    putItem: jest.fn(async () => undefined),
  };
  const verify: any = {
    docVerifyOn: jest.fn(async () => opts.verifyOn ?? true),
    mark: jest.fn(async (id: string, content: unknown) => ({ url: `https://check.example.test/verify/${id}`, contentHash: JSON.stringify(content) })),
    put: jest.fn(async () => { if (opts.failPut) throw Object.assign(new Error('x'), { name: 'ProvisionedThroughputExceededException' }); }),
    setStatus: jest.fn(async () => undefined),
    discard: jest.fn(async () => undefined),
  };
  return { svc: new CardCheckService(ddb, verify), ddb, verify };
}

describe('CardCheckService (#2386)', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  it('writes nothing while check codes are off or verification is not set up', async () => {
    for (const opts of [{ flag: false }, { verifyOn: false }]) {
      const b = build(opts);
      const out = await b.svc.issue({} as any, [{ holderId: S1, firstName: 'Maya', lastName: 'Okafor' }], batch, ctx);
      expect(out.size).toBe(0);
      expect(b.verify.put).not.toHaveBeenCalled();
      expect(b.ddb.putItem).not.toHaveBeenCalled();
    }
  });

  it('indexes each card with only the school, kind, card number, shortened name and last day', async () => {
    const { svc, verify, ddb } = build();
    const out = await svc.issue({} as any, [{ holderId: S1, firstName: 'Maya Grace', lastName: 'okafor' }, { holderId: S2, firstName: 'Leo' }], batch, ctx);
    expect(out.size).toBe(2);
    const rows = verify.put.mock.calls.map((c: any[]) => c[2]);
    const byName = Object.fromEntries(rows.map((r: any) => [r.holderName, r]));
    expect(Object.keys(byName).sort()).toEqual(['Leo', 'Maya O.']);
    for (const r of rows) {
      expect(Object.keys(r).sort()).toEqual(['contentHash', 'documentType', 'holderName', 'issuedOn', 'paperNumber', 'schoolName', 'validUntil']);
      expect(r).toMatchObject({ documentType: 'student_id_card', schoolName: 'Alder Ridge School', validUntil: '2027-06-15' });
    }
    const [id] = verify.put.mock.calls[0];
    expect(rows[0].paperNumber).toBe(cardNumberOf(id));
    expect(out.get(S1)?.cardNumber).toMatch(/^[0-9A-F]{8}$/);
    const keys = ddb.putItem.mock.calls.map((c: any[]) => c[1].entityKey as string);
    expect(keys.filter((k: string) => k.startsWith('PAPER_CHECK_ACTIVE')).sort()).toEqual([activeCardKey('student_id_card', S1), activeCardKey('student_id_card', S2)].sort());
    // Offboarding finds each public row through its marker.
    expect(keys).toContain(`ISSUED_DOCUMENT#student_id_card#${id}`);
    expect(verify.setStatus).not.toHaveBeenCalled();
  });

  it('withdraws the student\'s previous card of the same kind and exam when a new one prints', async () => {
    const EXAM = 'eeeeeeee-0000-4000-8000-000000000001';
    const previous = [{ entityKey: activeCardKey('admit_card', S1, EXAM), paperId: 'old-card' }];
    const { svc, verify, ddb } = build({ previous });
    await svc.issue({} as any, [{ holderId: S1, firstName: 'Maya', lastName: 'Okafor' }], { ...batch, kind: 'admit_card', scope: EXAM }, ctx);
    expect(ddb.batchGetItems.mock.calls[0][1]).toEqual([{ tenantId: 't1', entityKey: `PAPER_CHECK_ACTIVE#admit_card#${EXAM}#${S1}` }]);
    expect(verify.setStatus).toHaveBeenCalledWith(['old-card'], 't1', 'revoked');
  });

  it('a code that cannot be written fails the print, says so, and leaves the earlier cards standing', async () => {
    const previous = [{ entityKey: activeCardKey('student_id_card', S1), paperId: 'old-card' }];
    const { svc, verify, ddb } = build({ previous });
    verify.put.mockImplementation(async (_id: string, _t: string, row: { holderName: string }) => {
      if (row.holderName === 'Leo') throw Object.assign(new Error('x'), { name: 'AccessDeniedException' });
    });
    const err = await svc.issue({} as any, [{ holderId: S1, firstName: 'Maya', lastName: 'Okafor' }, { holderId: S2, firstName: 'Leo' }], batch, ctx).catch((e) => e);
    expect(err.getStatus()).toBe(503);
    expect(err.getResponse()).toMatchObject({ code: 'CHECK_CODE_UNAVAILABLE' });
    // Nothing of the failed print stands, and the card the student holds is not withdrawn.
    expect(verify.discard).toHaveBeenCalledWith(verify.put.mock.calls.find((c: any[]) => c[2].holderName !== 'Leo')![0], 't1');
    expect(verify.setStatus).not.toHaveBeenCalled();
    expect(ddb.putItem.mock.calls.filter((c: any[]) => c[1].entityType === 'PAPER_CHECK_ACTIVE')).toEqual([]);
  });

  it('once every code is written, an earlier card that cannot be withdrawn refuses the print', async () => {
    const previous = [{ entityKey: activeCardKey('student_id_card', S1), paperId: 'old-card' }];
    const { svc, verify } = build({ previous });
    verify.setStatus.mockRejectedValue(new Error('down'));
    const err = await svc.issue({} as any, [{ holderId: S1, firstName: 'Maya', lastName: 'Okafor' }], batch, ctx).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'CARD_NOT_CANCELLED' });
  });

  const OLD = 'abcdef01-0000-4000-8000-000000000001';
  const holder = { holderId: S1, firstName: 'Maya', lastName: 'Okafor' };

  /** The pointer a first print leaves behind. */
  async function printedOnce() {
    const b = build();
    await b.svc.issue({} as any, [holder], batch, ctx);
    return b.ddb.putItem.mock.calls.map((c: any[]) => c[1]).find((i: any) => i.entityType === 'PAPER_CHECK_ACTIVE');
  }

  it('printing or previewing the same card again keeps its number and cancels nothing', async () => {
    const pointer = await printedOnce();
    const { svc, verify, ddb } = build({ previous: [pointer] });
    const out = await svc.issue({} as any, [holder], batch, ctx);
    expect(out.get(S1)).toEqual({ cardNumber: cardNumberOf(pointer.paperId), verifyUrl: `https://check.example.test/verify/${pointer.paperId}` });
    expect(verify.put).not.toHaveBeenCalled();
    expect(verify.setStatus).not.toHaveBeenCalled();
    expect(ddb.putItem).not.toHaveBeenCalled();
  });

  it('a lost card gets a new number and the old one is cancelled; so does a card that now says something else', async () => {
    const pointer = await printedOnce();
    for (const next of [{ ...batch, replace: true }, { ...batch, validUntil: '2028-06-15' }]) {
      const { svc, verify } = build({ previous: [pointer] });
      const out = await svc.issue({} as any, [holder], next, ctx);
      expect(out.get(S1)?.cardNumber).not.toBe(cardNumberOf(pointer.paperId));
      expect(verify.setStatus).toHaveBeenCalledWith([pointer.paperId], 't1', 'revoked');
    }
  });

  const pointers = (ddb: any) => ddb.putItem.mock.calls.filter((c: any[]) => c[1].entityType === 'PAPER_CHECK_ACTIVE');

  it('a lost card is marked before it is cancelled, and one that cannot be cancelled prints nothing', async () => {
    const previous = [{ entityKey: activeCardKey('student_id_card', S1), paperId: OLD }];
    const { svc, verify, ddb } = build({ previous });
    verify.setStatus.mockRejectedValue(new Error('down'));
    const err = await svc.issue({} as any, [holder], { ...batch, replace: true }, ctx).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'CARD_NOT_CANCELLED' });
    expect(pointers(ddb).map((c: any[]) => c[1])).toEqual([expect.objectContaining({ paperId: OLD, cancelling: true })]);
  });

  it('never reprints a card whose cancel was started', async () => {
    const pointer = await printedOnce();
    const { svc, verify } = build({ previous: [{ ...pointer, cancelling: true }] });
    const out = await svc.issue({} as any, [holder], batch, ctx);
    expect(out.get(S1)?.cardNumber).not.toBe(cardNumberOf(pointer.paperId));
    expect(verify.setStatus).toHaveBeenCalledWith([pointer.paperId], 't1', 'revoked');
  });

  it('prints nothing when the holder cannot be pointed at the new card, and each write names the card it replaces', async () => {
    const first = build();
    first.ddb.putItem.mockImplementation(async (_c: unknown, item: { entityType: string }) => {
      if (item.entityType === 'PAPER_CHECK_ACTIVE') throw Object.assign(new Error('x'), { name: 'ConditionalCheckFailedException' });
    });
    const err = await first.svc.issue({} as any, [holder], batch, ctx).catch((e) => e);
    expect(err.getStatus()).toBe(503);
    expect(pointers(first.ddb)[0][2]).toBe('attribute_not_exists(entityKey)');

    const again = build({ previous: [{ entityKey: activeCardKey('student_id_card', S1), paperId: OLD }] });
    await again.svc.issue({} as any, [holder], batch, ctx);
    expect(pointers(again.ddb).map((c: any[]) => [c[2], c[4]])).toEqual(Array(2).fill(['paperId = :previous', { ':previous': OLD }]));
  });
});
