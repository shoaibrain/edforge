import { NotFoundException } from '@nestjs/common';
import { ResultCardsService } from './result-cards.service';

const card = () => ({ tenantId: 't', entityKey: 'k', cardId: 'c', enrollmentId: 'e', schoolId: 'school-B', status: 'draft', isActive: true, courseScores: [], version: 1 });

const writes: Array<[string, (s: ResultCardsService, ctx: any, schoolId?: string) => Promise<unknown>]> = [
  ['remark', (s, ctx, schoolId) => s.updateRemark('c', 'e', { classTeacherRemark: 'x' }, ctx, schoolId)],
  ['conduct', (s, ctx, schoolId) => s.updateConduct('c', 'e', { conduct: 'x' }, ctx, schoolId)],
  ['publish', (s, ctx, schoolId) => s.publishResultCard('c', 'e', {}, ctx, undefined, schoolId)],
];

function setup() {
  const putItem = jest.fn(async () => {});
  const db = { getClient: async () => ({}), getItem: async () => card(), putItem };
  const events = { publishResultCardUpdated: async () => {}, publishResultPublished: async () => {} };
  const service = new ResultCardsService(db as any, events as any, { handleResultPublished: async () => {} } as any);
  (service as any).withReadPositions = async (c: unknown) => c;
  return { service, putItem };
}

const staff = { tenantId: 't', userId: 'u', role: 'TenantUser', jwtToken: '' } as any;

describe.each(writes)('result card %s: the card must be at the caller\'s school', (_name, write) => {
  it('refuses another school\'s card and writes nothing', async () => {
    const { service, putItem } = setup();
    await expect(write(service, staff, 'school-A')).rejects.toBeInstanceOf(NotFoundException);
    expect(putItem).not.toHaveBeenCalled();
  });

  it('refuses a non-admin who names no school', async () => {
    const { service, putItem } = setup();
    await expect(write(service, staff)).rejects.toBeInstanceOf(NotFoundException);
    expect(putItem).not.toHaveBeenCalled();
  });

  it('writes at the card\'s own school, and for a tenant admin who names none', async () => {
    const own = setup();
    await write(own.service, staff, 'school-B');
    expect(own.putItem).toHaveBeenCalledTimes(1);
    const admin = setup();
    await write(admin.service, { ...staff, role: 'TenantAdmin' });
    expect(admin.putItem).toHaveBeenCalledTimes(1);
  });
});
