import { deviceResponseSchema, setDeviceCredentialSchema } from './device.schema';

describe('device schemas (#1934)', () => {
  const ids = { schoolId: '11111111-1111-4111-8111-111111111111', personId: '22222222-2222-4222-8222-222222222222' };

  it('maps only cards and enrolment numbers by hand, never QR', () => {
    expect(setDeviceCredentialSchema.safeParse({ ...ids, kind: 'rfid_card', value: 'A1B2', personType: 'student' }).success).toBe(true);
    expect(setDeviceCredentialSchema.safeParse({ ...ids, kind: 'qr', value: 'x', personType: 'student' }).success).toBe(false);
  });

  it('never carries the stored key hash in a device response', () => {
    const parsed = deviceResponseSchema.parse({
      schoolId: ids.schoolId, deviceId: 'd', label: 'Gate', accepts: ['qr'], status: 'active', keyHash: 'secret-hash',
      keyHint: 'ab12', keyIssuedAt: 'c', createdAt: 'c', createdBy: 'u', updatedAt: 'c', updatedBy: 'u', version: 1,
    });
    expect(parsed).not.toHaveProperty('keyHash');
  });
});
