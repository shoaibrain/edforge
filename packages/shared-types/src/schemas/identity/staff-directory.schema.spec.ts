import { staffDirectoryItemSchema } from './staff.schema';

describe('staffDirectoryItemSchema (CORE-2.B00, POL-03)', () => {
  const item = {
    staffId: '11111111-1111-4111-8111-111111111111',
    firstName: 'Asha',
    lastSurname: 'Rai',
    email: 'asha@example.test',
    primarySchoolId: '22222222-2222-4222-8222-222222222222',
    role: 'teacher',
    status: 'active',
    projection: 'directory',
  };

  it('parses a directory item', () => {
    expect(staffDirectoryItemSchema.parse(item)).toMatchObject({ projection: 'directory' });
  });

  it('strips HR fields if a mapper ever leaves them in', () => {
    const parsed = staffDirectoryItemSchema.parse({ ...item, birthDate: '1990-01-01', phone: '9800000000', addresses: [] }) as Record<string, unknown>;
    expect(parsed.birthDate).toBeUndefined();
    expect(parsed.phone).toBeUndefined();
    expect(parsed.addresses).toBeUndefined();
  });

  it('requires the directory marker', () => {
    expect(staffDirectoryItemSchema.safeParse({ ...item, projection: undefined }).success).toBe(false);
  });
});
