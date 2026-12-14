import { SectionAttendanceController } from './section-attendance.controller';

/** #1806: a bulk save that left rows unsaved never answers 201. */
describe('POST section-attendance/bulk status', () => {
  const tenant = { userId: 'u1', tenantId: 't1' } as never;
  const req = { headers: {} } as never;
  const call = async (success: boolean) => {
    const body = { success, outcomes: [] };
    const service = { recordBulkSectionAttendance: jest.fn(async () => body) };
    const res = { status: jest.fn() };
    const out = await new SectionAttendanceController(service as never).recordBulkSectionAttendance({} as never, tenant, req, res as never);
    return { out, body, res };
  };

  it('answers 207 with the per-row outcomes when any row was not saved', async () => {
    const { out, body, res } = await call(false);
    expect(res.status).toHaveBeenCalledWith(207);
    expect(out).toBe(body);
  });

  it('keeps the default 201 when every row was saved', async () => {
    const { res } = await call(true);
    expect(res.status).not.toHaveBeenCalled();
  });
});
