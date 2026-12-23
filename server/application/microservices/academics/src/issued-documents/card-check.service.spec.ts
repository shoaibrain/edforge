import { CardCheckService, activeCardKey, cardNumberOf } from './card-check.service';

const SCHOOL = 'aaaaaaaa-0000-4000-8000-000000000001';
const S1 = 'bbbbbbbb-0000-4000-8000-000000000001';
const S2 = 'bbbbbbbb-0000-4000-8000-000000000002';
const ctx: any = { tenantId: 't1', userId: 'u1', jwtToken: 'j' };
const batch = { kind: 'student_id_card' as const, schoolId: SCHOOL, schoolName: 'Alder Ridge School', issuedOn: '2026-12-23', validUntil: '2027-06-15' };

function build(opts: { flag?: boolean; verifyOn?: boolean; previous?: Array<{ entityKey: string; paperId: string }>; failPut?: boolean } = {}) {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: opts.flag === false ? {} : { acadPaperCheckCodes: 'enforce' } });
  const ddb: any = {
    batchGetItems: jest.fn(async () => opts.previous ?? []),
    putItem: jest.fn(async () => undefined),
  };
  const verify: any = {
    docVerifyOn: jest.fn(async () => opts.verifyOn ?? true),
    mark: jest.fn(async (id: string) => ({ url: `https://check.example.test/verify/${id}`, contentHash: `h-${id}` })),
    put: jest.fn(async () => { if (opts.failPut) throw Object.assign(new Error('x'), { name: 'ProvisionedThroughputExceededException' }); }),
    setStatus: jest.fn(async () => undefined),
  };
  return { svc: new CardCheckService(ddb, verify), ddb, verify };
}

describe('CardCheckService (#2386)', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  it('writes nothing while check codes are off or verification is not set up', async () => {
    for (const opts of [{ flag: false }, { verifyOn: false }]) {
      const b = build(opts);
      const out = await b.svc.issue({} as any, [{ studentId: S1, firstName: 'Maya', lastName: 'Okafor' }], batch, ctx);
      expect(out.size).toBe(0);
      expect(b.verify.put).not.toHaveBeenCalled();
      expect(b.ddb.putItem).not.toHaveBeenCalled();
    }
  });

  it('indexes each card with only the school, kind, card number, shortened name and last day', async () => {
    const { svc, verify, ddb } = build();
    const out = await svc.issue({} as any, [{ studentId: S1, firstName: 'Maya Grace', lastName: 'okafor' }, { studentId: S2, firstName: 'Leo' }], batch, ctx);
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
    expect(ddb.putItem.mock.calls.map((c: any[]) => c[1].entityKey).sort()).toEqual([activeCardKey('student_id_card', S1), activeCardKey('student_id_card', S2)].sort());
    expect(verify.setStatus).not.toHaveBeenCalled();
  });

  it('withdraws the student\'s previous card of the same kind and exam when a new one prints', async () => {
    const EXAM = 'eeeeeeee-0000-4000-8000-000000000001';
    const previous = [{ entityKey: activeCardKey('admit_card', S1, EXAM), paperId: 'old-card' }];
    const { svc, verify, ddb } = build({ previous });
    await svc.issue({} as any, [{ studentId: S1, firstName: 'Maya', lastName: 'Okafor' }], { ...batch, kind: 'admit_card', scope: EXAM }, ctx);
    expect(ddb.batchGetItems.mock.calls[0][1]).toEqual([{ tenantId: 't1', entityKey: `PAPER_CHECK_ACTIVE#admit_card#${EXAM}#${S1}` }]);
    expect(verify.setStatus).toHaveBeenCalledWith(['old-card'], 't1', 'revoked');
  });

  it('a card whose code cannot be written prints without one instead of failing the batch', async () => {
    const { svc } = build({ failPut: true });
    const out = await svc.issue({} as any, [{ studentId: S1, firstName: 'Maya', lastName: 'Okafor' }], batch, ctx);
    expect(out.size).toBe(0);
  });
});
