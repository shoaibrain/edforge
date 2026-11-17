import { createHmac, randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { InitiateAuthCommand, RespondToAuthChallengeCommand } from '@aws-sdk/client-cognito-identity-provider';
import {
  PERSONAS,
  PROBES,
  SRP_G,
  SRP_K,
  SRP_N,
  compare,
  countOf,
  discoverContext,
  modPow,
  padHex,
  renderMatrix,
  runProbes,
  sanitize,
  srpClientKey,
  srpEphemeral,
  srpKey,
  srpSignIn,
  srpSignature,
  srpTimestamp,
  srpU,
  srpX,
  toExpected,
  type CognitoLike,
  type ExpectedCell,
  type Get,
  type Matrix,
  type Observed,
  type ProbeContext,
} from './core-iam-smoke';

const SCHOOL_A = '11111111-1111-4111-8111-111111111111';
const SCHOOL_B = '22222222-2222-4222-8222-222222222222';
const CHILD = '33333333-3333-4333-8333-333333333333';

/** The server half of SRP, as Cognito computes it, from a stored verifier. */
function fakeSrpServer(poolName: string, userId: string, password: string) {
  const saltHex = randomBytes(16).toString('hex');
  const v = modPow(SRP_G, srpX(poolName, userId, password, saltHex), SRP_N);
  const b = BigInt(`0x${randomBytes(64).toString('hex')}`);
  const B = (SRP_K * v + modPow(SRP_G, b, SRP_N)) % SRP_N;
  const keyFor = (A: bigint) => {
    const u = srpU(A, B);
    return srpKey(modPow((A * modPow(v, u, SRP_N)) % SRP_N, b, SRP_N), u);
  };
  return { saltHex, B, keyFor };
}

describe('SRP', () => {
  it('pads hex the way Cognito does', () => {
    expect(padHex(0x7fn)).toBe('7f');
    expect(padHex(0x80n)).toBe('0080');
    expect(padHex(0xabcn)).toBe('0abc');
    expect(padHex('FF')).toBe('00ff');
  });

  it('formats the timestamp with an unpadded day of month', () => {
    expect(srpTimestamp(new Date(Date.UTC(2026, 10, 7, 3, 4, 5)))).toBe('Sat Nov 7 03:04:05 UTC 2026');
  });

  it('derives the same session key as a server holding the verifier', () => {
    const server = fakeSrpServer('pool123', 'user-1', 'correct horse');
    const { a, A } = srpEphemeral();
    const client = srpClientKey({ a, A, B: server.B, saltHex: server.saltHex, poolName: 'pool123', userId: 'user-1', password: 'correct horse' });
    expect(client.equals(server.keyFor(A))).toBe(true);
    expect(client).toHaveLength(16);
  });

  it('derives a different key from a wrong password', () => {
    const server = fakeSrpServer('pool123', 'user-1', 'correct horse');
    const { a, A } = srpEphemeral();
    const client = srpClientKey({ a, A, B: server.B, saltHex: server.saltHex, poolName: 'pool123', userId: 'user-1', password: 'wrong horse' });
    expect(client.equals(server.keyFor(A))).toBe(false);
  });

  it('refuses a B that is a multiple of N', () => {
    const { a, A } = srpEphemeral();
    expect(() => srpClientKey({ a, A, B: SRP_N, saltHex: '00', poolName: 'p', userId: 'u', password: 'x' })).toThrow(/invalid B/);
  });

  it('signs in through InitiateAuth and RespondToAuthChallenge and returns the ID token', async () => {
    const poolName = 'Abc123';
    const userId = 'srp-user-id';
    const server = fakeSrpServer(poolName, userId, 'p4ssw0rd!');
    const secretBlock = randomBytes(32).toString('base64');
    let A: bigint | undefined;
    const sent: unknown[] = [];
    const cognito: CognitoLike = {
      send: async (cmd: unknown) => {
        sent.push(cmd);
        if (cmd instanceof InitiateAuthCommand) {
          expect(cmd.input.AuthFlow).toBe('USER_SRP_AUTH');
          A = BigInt(`0x${cmd.input.AuthParameters!.SRP_A}`);
          return {
            ChallengeName: 'PASSWORD_VERIFIER',
            Session: 'sess',
            ChallengeParameters: { SALT: server.saltHex, SRP_B: server.B.toString(16), SECRET_BLOCK: secretBlock, USER_ID_FOR_SRP: userId },
          };
        }
        if (cmd instanceof RespondToAuthChallengeCommand) {
          const r = cmd.input.ChallengeResponses!;
          const want = createHmac('sha256', server.keyFor(A!))
            .update(Buffer.concat([Buffer.from(poolName), Buffer.from(userId), Buffer.from(secretBlock, 'base64'), Buffer.from(r.TIMESTAMP)]))
            .digest('base64');
          if (r.PASSWORD_CLAIM_SIGNATURE !== want || r.USERNAME !== userId || cmd.input.Session !== 'sess') {
            throw Object.assign(new Error('Incorrect username or password.'), { name: 'NotAuthorizedException' });
          }
          return { AuthenticationResult: { IdToken: 'id-token' } };
        }
        throw new Error('unexpected command');
      },
    };
    const cfg = { userPoolId: `ap-south-1_${poolName}`, clientId: 'client' };
    await expect(srpSignIn(cognito, cfg, 'persona@example.test', 'p4ssw0rd!')).resolves.toBe('id-token');
    await expect(srpSignIn(cognito, cfg, 'persona@example.test', 'nope')).rejects.toMatchObject({ name: 'NotAuthorizedException' });
    expect(sent).toHaveLength(4);
  });

  it('signature matches a recomputation', () => {
    const key = Buffer.alloc(16, 7);
    const sig = srpSignature(key, 'pool', 'user', Buffer.from('block').toString('base64'), 'Sat Nov 7 03:04:05 UTC 2026');
    expect(sig).toBe(createHmac('sha256', key).update('pooluserblockSat Nov 7 03:04:05 UTC 2026').digest('base64'));
  });
});

describe('countOf', () => {
  it.each([
    ['items', '{"items":[1,2,3],"hasMore":false}', 3],
    ['siblings', '{"family":null,"siblings":[1,2]}', 2],
    ['enrollments', '{"studentId":"x","enrollments":[1],"total":1}', 1],
    ['array', '[]', 0],
    ['schoolRoles', '{"userId":"x","globalRole":"TenantUser","schoolRoles":[1,2]}', 2],
    ['schoolPermissions', '{"isFullAccess":false,"schoolPermissions":[1]}', 1],
    ['object', '{"anything":true}', 1],
    ['csv', 'a,b\n1,2\n3,4\n', 2],
    ['csv', 'a,b\r\n', 0],
  ] as const)('%s counts %s as %d', (kind, text, n) => {
    expect(countOf(kind, text)).toBe(n);
  });

  it('is undefined for an unexpected shape', () => {
    expect(countOf('items', '[1,2]')).toBeUndefined();
    expect(countOf('array', '{"items":[]}')).toBeUndefined();
    expect(countOf('items', 'not json')).toBeUndefined();
  });
});

describe('compare', () => {
  const expected: Matrix<ExpectedCell> = {
    teacher: {
      'families.list': { status: 200, known: 'SEC-05' },
      'users.list': { status: 403 },
      'staff.list': { status: 200, count: 3 },
      'students.list': 'unverified',
    },
  };

  it('passes a match and tags known leaks', () => {
    const r = compare(expected, {
      teacher: {
        'families.list': { status: 200, count: 2 },
        'users.list': { status: 403 },
        'staff.list': { status: 200, count: 3 },
        'students.list': { status: 200, count: 20 },
      },
    });
    expect(r.diffs).toEqual([]);
    expect(r.known).toEqual(['teacher × families.list: 200/2 KNOWN:SEC-05']);
    expect(r.unverified).toEqual(['teacher × students.list: 200/20']);
  });

  it('reports a status difference, a count difference and a missing probe', () => {
    const r = compare(expected, {
      teacher: { 'families.list': { status: 403 }, 'staff.list': { status: 200, count: 4 } },
    });
    expect(r.diffs).toEqual([
      'teacher × families.list: expected 200, got 403',
      'teacher × staff.list: expected count 3, got 200/4',
      'teacher × users.list: not probed',
    ]);
  });

  it('treats a failed sign-in or a skipped probe as a difference from a set cell', () => {
    const r = compare({ parent: { 'users.list': { status: 403 } } }, { parent: { 'users.list': { status: 'signin-failed' } } });
    expect(r.diffs).toEqual(['parent × users.list: expected 403, got signin-failed']);
  });

  it('counts a cell absent from the expected file as unverified', () => {
    expect(compare({}, { vp: { 'users.list': { status: 403 } } }).unverified).toEqual(['vp × users.list: 403']);
  });
});

describe('toExpected', () => {
  it('records observed cells and keeps known tags', () => {
    const out = toExpected(
      { teacher: { 'families.list': { status: 200, count: 2 }, 'staff.detail': { status: 'skip' } } },
      { teacher: { 'families.list': { status: 200, known: 'SEC-05' } } },
    );
    expect(out).toEqual({ teacher: { 'families.list': { status: 200, count: 2, known: 'SEC-05' }, 'staff.detail': 'unverified' } });
  });
});

describe('sanitize and output', () => {
  it('strips ids, emails and tokens', () => {
    const text = sanitize(`x ${CHILD} success+core-parent@simulator.amazonses.com eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl y`);
    expect(text).toBe('x <id> <email> <token> y');
  });

  it('the rendered matrix carries probe keys, statuses and counts only', () => {
    const observed: Matrix<Observed> = { parent: { 'users.list': { status: 403 }, 'families.list': { status: 200, count: 0 } } };
    const out = renderMatrix(observed, PROBES);
    expect(out).toContain('403');
    expect(out).toContain('200/0');
    expect(out).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-|@|eyJ/i);
  });
});

describe('probing', () => {
  const ctx: ProbeContext = { schoolA: SCHOOL_A, schoolB: SCHOOL_B, childA: CHILD };

  it('skips probes whose context id was not found and records non-2xx without a count', async () => {
    const seen: string[] = [];
    const get: Get = async (path) => {
      seen.push(path);
      if (path.startsWith('/users?')) return { status: 403, text: '{"message":"Forbidden"}' };
      if (path.includes('/enrollments/export')) return { status: 200, text: 'h\nr\n' };
      return { status: 200, text: '{"items":[],"siblings":[],"enrollments":[]}' };
    };
    const row = await runProbes(get, 'token', ctx);
    expect(row['families.members']).toEqual({ status: 'skip' });
    expect(row['enrollments.export']).toEqual({ status: 'skip' });
    expect(row['staff.detail']).toEqual({ status: 'skip' });
    expect(row['users.list']).toEqual({ status: 403 });
    expect(row['timeline.cross-school']).toEqual({ status: 200, count: 0 });
    expect(seen.every((p) => p.startsWith('/'))).toBe(true);
    expect(seen).toContain(`/academics/students/${CHILD}/timeline?schoolId=${SCHOOL_B}`);
  });

  it('discovers context from the seeded markers with the admin token', async () => {
    const get: Get = async (path) => {
      const body = (b: unknown) => ({ status: 200, text: JSON.stringify(b) });
      if (path.startsWith('/academics/students?')) return body({ items: [{ studentId: 'other', studentNumber: 'X' }, { studentId: CHILD, studentNumber: 'CORESEED-A' }] });
      if (path.endsWith(`/family?schoolId=${SCHOOL_A}`)) return body({ family: { id: 'fam' }, siblings: [] });
      if (path.endsWith('/academic-years/current')) return body({ yearId: 'year' });
      if (path.startsWith('/users?')) return body({ items: [{ userId: 'pu', email: 'SUCCESS+core-principal@simulator.amazonses.com' }] });
      if (path.startsWith('/staff/by-email')) return body({ staffId: 'ps' });
      return { status: 404, text: '' };
    };
    expect(await discoverContext(get, 'admin', SCHOOL_A, SCHOOL_B)).toEqual({
      schoolA: SCHOOL_A,
      schoolB: SCHOOL_B,
      childA: CHILD,
      familyId: 'fam',
      yearId: 'year',
      principalUserId: 'pu',
      principalStaffId: 'ps',
    });
  });
});

describe('core-iam-smoke.expected.json', () => {
  const file = JSON.parse(readFileSync(join(__dirname, 'core-iam-smoke.expected.json'), 'utf8'));

  const states = Object.keys(file).filter((k) => k !== 'description');

  it('has a dark block', () => {
    expect(states).toContain('dark');
  });

  it.each(states)('state %s covers every persona × probe, with valid cells only', (state) => {
    const block = file[state] as Matrix<ExpectedCell>;
    expect(Object.keys(block).sort()).toEqual([...PERSONAS].sort());
    for (const row of Object.values(block)) {
      expect(Object.keys(row!).sort()).toEqual(PROBES.map((p) => p.key).sort());
      for (const cell of Object.values(row!)) {
        if (cell === 'unverified') continue;
        expect(typeof cell!.status).toBe('number');
        if (cell!.known) expect(cell!.known).toMatch(/^(SEC|XM|LC|GP|DATA|UX)-\d{2}$/);
      }
    }
  });

  it('carries no ids or emails', () => {
    expect(JSON.stringify(file)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-|@/i);
  });
});
