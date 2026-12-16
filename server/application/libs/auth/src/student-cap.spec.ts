import { ForbiddenException } from '@nestjs/common';
import { PlatformStudentCapReader, StudentCapGate, studentCapRefusal } from './student-cap';

describe('studentCapRefusal', () => {
  it('allows a batch that fits the room left under the cap', () => {
    expect(studentCapRefusal(10, { cap: 50, snapshot: 40 })).toBeNull();
  });

  it('refuses a batch larger than the room left', () => {
    const r = studentCapRefusal(11, { cap: 50, snapshot: 40 });
    expect(r?.code).toBe('PLAN_STUDENT_CAP');
    expect(r?.message).toContain('room for 10');
  });

  it('treats a snapshot above the cap as no room, not negative room', () => {
    expect(studentCapRefusal(1, { cap: 50, snapshot: 60 })?.message).toContain('room for 0');
  });

  it('never refuses without a cap', () => {
    expect(studentCapRefusal(500, { cap: null, snapshot: 10 })).toBeNull();
  });

  it('never reads a missing snapshot as 0', () => {
    expect(studentCapRefusal(500, { cap: 50, snapshot: null })).toBeNull();
  });

  it('ignores an empty or invalid batch', () => {
    expect(studentCapRefusal(0, { cap: 50, snapshot: 50 })).toBeNull();
    expect(studentCapRefusal(Number.NaN, { cap: 50, snapshot: 50 })).toBeNull();
  });
});

describe('StudentCapGate', () => {
  const gate = (read: () => Promise<{ cap: number | null; snapshot: number | null }>) => new StudentCapGate({ read }, 'test');

  it('throws 403 with the cap code when the batch does not fit', async () => {
    await expect(gate(async () => ({ cap: 50, snapshot: 45 })).check('t1', 'bearer', 6)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('passes when the read fails', async () => {
    await expect(gate(async () => { throw new Error('denied'); }).check('t1', 'bearer', 600)).resolves.toBeUndefined();
  });

  it('passes without a bearer and does not read', async () => {
    const read = jest.fn();
    await gate(read).check('t1', '', 600);
    expect(read).not.toHaveBeenCalled();
  });
});

describe('PlatformStudentCapReader', () => {
  const clientWith = (plan: Record<string, unknown> | undefined, usage: Array<Record<string, unknown>>) => {
    const send = jest.fn(async (cmd: { params: Record<string, unknown> }) =>
      'Key' in cmd.params ? { Item: plan } : { Items: usage });
    return { send } as never;
  };
  const reader = (client: never) => new PlatformStudentCapReader(async () => client, { PLATFORM_TABLE_NAME: 'tbl' });

  it('returns the cap and the latest snapshot', async () => {
    const c = clientWith({ activeStudentCap: 50 }, [{ activeStudents: 42 }]);
    expect(await reader(c).read('t1', 'b')).toEqual({ cap: 50, snapshot: 42 });
  });

  it('does not query usage when the plan has no cap', async () => {
    const c = clientWith({}, [{ activeStudents: 42 }]);
    expect(await reader(c).read('t1', 'b')).toEqual({ cap: null, snapshot: null });
    expect((c as unknown as { send: jest.Mock }).send).toHaveBeenCalledTimes(1);
  });

  it('returns a null snapshot when no usage row exists', async () => {
    expect(await reader(clientWith({ activeStudentCap: 50 }, [])).read('t1', 'b')).toEqual({ cap: 50, snapshot: null });
  });

  it('queries newest first, one row, under the tenant partition', async () => {
    const c = clientWith({ activeStudentCap: 50 }, []);
    await reader(c).read('t1', 'b');
    const q = (c as unknown as { send: jest.Mock }).send.mock.calls[1][0].params;
    expect(q).toMatchObject({ ScanIndexForward: false, Limit: 1, ExpressionAttributeValues: { ':pk': 't1', ':u': 'USAGE#' } });
  });
});
