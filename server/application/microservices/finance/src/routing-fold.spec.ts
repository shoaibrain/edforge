import { BadRequestException } from '@nestjs/common';
import { PaymentsController } from './payments/payments.controller';
import { AgreementsController } from './agreements/agreements.controller';
import { FeeStructuresController } from './fee-structures/fee-structures.controller';
import { DrawerClosesController } from './payments/drawer-closes.controller';
import { CancelAgreementDtoZ } from './common/dto/zod-dtos';
import { ZodValidationPipe } from 'nestjs-zod';

const tenant = { tenantId: 't', userId: 'u', role: 'Accountant' } as any;
const req = { headers: {} } as any;
const S = 's-1';
const uuid = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const parse = (body: unknown) => new ZodValidationPipe().transform(body, { type: 'body', metatype: CancelAgreementDtoZ });

describe('agreement cancel with mode=end', () => {
  const svc = { cancel: jest.fn().mockResolvedValue({ id: 'a' }), end: jest.fn().mockResolvedValue({ scheduled: false }) };
  const ctrl = new AgreementsController(svc as any);

  it('plain body cancels', async () => {
    await ctrl.cancel(S, 'a', parse({ version: 2, reason: 'x' }) as any, tenant, req);
    expect(svc.cancel).toHaveBeenCalled();
    expect(svc.end).not.toHaveBeenCalled();
  });

  it('mode=end maps endMode to the end mode', async () => {
    await ctrl.cancel(S, 'a', parse({ version: 2, mode: 'end', endMode: 'termEnd', reason: 'left' }) as any, tenant, req);
    expect(svc.end).toHaveBeenCalledWith(S, 'a', { version: 2, mode: 'termEnd', endsOn: undefined, paidAhead: undefined, reason: 'left' }, expect.anything());
  });

  it('mode=end without endMode or reason is a 400', () => {
    expect(() => parse({ version: 2, mode: 'end' })).toThrow(BadRequestException);
  });
});

describe('fee-structures POST ?action=copy-year', () => {
  const svc = { copyYear: jest.fn().mockResolvedValue({ created: 1 }), create: jest.fn().mockResolvedValue({ id: 'f' }) };
  const ctrl = new FeeStructuresController(svc as any);

  it('copies with a valid body', async () => {
    await ctrl.create(S, 'copy-year', { fromAcademicYearId: uuid(1), toAcademicYearId: uuid(2) }, tenant, req);
    expect(svc.copyYear).toHaveBeenCalled();
    expect(svc.create).not.toHaveBeenCalled();
  });

  it('rejects an invalid copy body and an unknown action', async () => {
    await expect(ctrl.create(S, 'copy-year', {}, tenant, req)).rejects.toBeInstanceOf(BadRequestException);
    await expect(ctrl.create(S, 'nope', {}, tenant, req)).rejects.toMatchObject({ response: { code: 'INVALID_ACTION' } });
  });
});

describe('payments POST ?action=drawer-close', () => {
  const svc = { close: jest.fn().mockResolvedValue({ day: '2026-12-14' }) };
  const ctrl = new DrawerClosesController(svc as any);

  it('closes only with the action', async () => {
    await ctrl.close(S, 'drawer-close', { day: '2026-12-14', countedCash: 10 } as any, tenant, req);
    expect(svc.close).toHaveBeenCalled();
    await expect(ctrl.close(S, undefined, {} as any, tenant, req)).rejects.toMatchObject({ response: { code: 'INVALID_ACTION' } });
  });
});

describe('payments GET summary?view=drawer', () => {
  it('lists drawer closes for a day and needs a valid day', async () => {
    const drawer = { list: jest.fn().mockResolvedValue({ items: [] }) };
    const ctrl = new PaymentsController({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, drawer as any, {} as any);
    await expect(ctrl.getPaymentsSummary(S, undefined, undefined, 'drawer', '2026-12-14', tenant, req)).resolves.toEqual({ items: [] });
    await expect(ctrl.getPaymentsSummary(S, undefined, undefined, 'drawer', undefined, tenant, req)).rejects.toBeInstanceOf(BadRequestException);
  });
});
