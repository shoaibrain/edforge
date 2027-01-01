import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { PROFILE_PHOTO_MAX_BYTES, profilePhotoUploadRequestSchema } from '@aibrains/shared-types';
const sharp = require('sharp') as typeof import('sharp').default;
import { ProfilePhotoService } from './profile-photo.service';
import { TenantObjectStorageService } from '../common/services/tenant-object-storage.service';
import type { RequestContext } from '../common/entities/base.entity';

const T = 'tenant-1';
const V = '0b6c8f3e-1d2a-4c5b-9e7f-112233445566';
const admin: RequestContext = { userId: 'admin-1', tenantId: T, email: 'a@x.test', globalRole: 'TenantAdmin', jwtToken: 'jwt' };
const self: RequestContext = { userId: 'user-1', tenantId: T, email: 'u@x.test', globalRole: 'TenantUser', jwtToken: 'jwt' };
const other: RequestContext = { userId: 'user-9', tenantId: T, email: 'o@x.test', globalRole: 'TenantUser', jwtToken: 'jwt' };
const userKey = `photo-upload/${T}/users/user-1/${V}.png`;
const servedKey = `tenants/${T}/users/user-1/photo/${V}.png`;
const thumbKey = `tenants/${T}/users/user-1/photo/${V}.w96.jpg`;

let png: Buffer;
let gpsJpeg: Buffer;
beforeAll(async () => {
  png = await sharp({ create: { width: 120, height: 160, channels: 3, background: '#336699' } }).png().toBuffer();
  gpsJpeg = await sharp({ create: { width: 320, height: 240, channels: 3, background: '#c85028' } })
    .withMetadata({ orientation: 6 })
    .withExif({ IFD0: { Make: 'PhoneCo' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '27/1 42/1 0/1' } })
    .jpeg()
    .toBuffer();
});

function setup(
  record: Record<string, unknown> | null = { userId: 'user-1' },
  counterparts: Record<string, Record<string, unknown> | null> = {},
) {
  const db = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: jest.fn().mockReturnValue('edforge-identity-basic'),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key in counterparts ? counterparts[key] : record)),
    updateItem: jest.fn().mockResolvedValue({}),
    transactWrite: jest.fn().mockResolvedValue({}),
  };
  const storage = {
    presignPut: jest.fn().mockResolvedValue('https://s3.test/put'),
    head: jest.fn().mockResolvedValue({ contentType: 'image/png', contentLength: 1000 }),
    get: jest.fn(async (_jwt: string, _key: string): Promise<{ bytes: Buffer; contentType: string } | null> => ({ bytes: png, contentType: 'image/png' })),
    put: jest.fn().mockResolvedValue(undefined),
  };
  const service = new ProfilePhotoService(db as any, storage as any);
  return { db, storage, service };
}

const user = { kind: 'users' as const, id: 'user-1' };
const staff = { kind: 'staff' as const, id: 'staff-1' };

describe('ProfilePhotoService — presign (R4B-6 BA5)', () => {
  it('signs a PUT under the user prefix with the type and size', async () => {
    const { service, storage } = setup();
    const out = await service.presign(user, { contentType: 'image/png', size: 1000 }, self);
    expect(out.key).toMatch(new RegExp(`^photo-upload/${T}/users/user-1/[0-9a-f-]{36}\\.png$`));
    expect(out).toMatchObject({ uploadUrl: 'https://s3.test/put', headers: { 'Content-Type': 'image/png' }, expiresIn: 300 });
    expect(storage.presignPut).toHaveBeenCalledWith('jwt', out.key, 'image/png', 1000, 300);
  });

  it('staff keys live under the staff prefix', async () => {
    const { service } = setup({ staffId: 'staff-1', employmentStatus: 'active' });
    const out = await service.presign(staff, { contentType: 'image/webp', size: 10 }, admin);
    expect(out.key).toMatch(new RegExp(`^photo-upload/${T}/staff/staff-1/[0-9a-f-]{36}\\.webp$`));
  });

  it('#2842: presign and complete refuse ended or archived staff with 409 STAFF_NOT_ACTIVE', async () => {
    const archived = setup({ staffId: 'staff-1', userId: 'user-1', employmentStatus: 'terminated', archivedAt: '2026-12-01T00:00:00Z' });
    await expect(archived.service.presign(staff, { contentType: 'image/png', size: 10 }, admin)).rejects.toMatchObject({
      status: 409,
      response: { code: 'STAFF_NOT_ACTIVE' },
    });
    await expect(archived.service.complete(staff, { key: `photo-upload/${T}/staff/staff-1/${V}.png` }, self)).rejects.toMatchObject({
      status: 409,
      response: { code: 'STAFF_NOT_ACTIVE' },
    });
    expect(archived.storage.presignPut).not.toHaveBeenCalled();
    expect(archived.db.updateItem).not.toHaveBeenCalled();
    expect(archived.db.transactWrite).not.toHaveBeenCalled();
  });

  it('refuses another type and an oversized photo', async () => {
    const { service } = setup();
    await expect(service.presign(user, { contentType: 'image/gif' as any, size: 10 }, self)).rejects.toBeInstanceOf(UnsupportedMediaTypeException);
    await expect(service.presign(user, { contentType: 'image/png', size: PROFILE_PHOTO_MAX_BYTES + 1 }, self)).rejects.toBeInstanceOf(PayloadTooLargeException);
    await expect(service.presign(user, { contentType: 'image/png', size: 0 }, self)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('the request schema allows only jpeg/png/webp up to 2 MB', () => {
    expect(profilePhotoUploadRequestSchema.safeParse({ contentType: 'image/jpeg', size: PROFILE_PHOTO_MAX_BYTES }).success).toBe(true);
    expect(profilePhotoUploadRequestSchema.safeParse({ contentType: 'image/svg+xml', size: 10 }).success).toBe(false);
    expect(profilePhotoUploadRequestSchema.safeParse({ contentType: 'image/png', size: PROFILE_PHOTO_MAX_BYTES + 1 }).success).toBe(false);
  });

  it("another user's photo needs TenantAdmin; a missing user is 404", async () => {
    const { service } = setup();
    await expect(service.presign(user, { contentType: 'image/png', size: 10 }, other)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(setup(null).service.presign(user, { contentType: 'image/png', size: 10 }, admin)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('a staff member manages their own photo through the linked login; others need TenantAdmin', async () => {
    const linked = setup({ staffId: 'staff-1', userId: 'user-1', employmentStatus: 'active' });
    await expect(linked.service.presign(staff, { contentType: 'image/png', size: 10 }, self)).resolves.toBeDefined();
    await expect(linked.service.presign(staff, { contentType: 'image/png', size: 10 }, other)).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('ProfilePhotoService — complete (R4B-6 BA5)', () => {
  it('stores a fresh key and its uuid as the version, and returns the versioned URL', async () => {
    const { service, db } = setup();
    const out = await service.complete(user, { key: userKey }, self);
    expect(out.photoVersion).toMatch(/^[0-9a-f-]{36}$/);
    expect(out.photoVersion).not.toBe(V);
    expect(out.photoUrl).toBe(`/users/user-1/photo?v=${out.photoVersion}`);
    const [, tenantId, entityKey, expr, values, cond, names] = db.updateItem.mock.calls[0];
    expect([tenantId, entityKey]).toEqual([T, 'USER#user-1']);
    expect(cond).toContain('attribute_exists(entityKey)');
    expect(cond).toContain('attribute_not_exists(#link_p)');
    expect(cond).toContain('attribute_not_exists(#ver_p)');
    expect(names).toMatchObject({ '#ver': 'version', '#link_p': 'staffId', '#ver_p': 'version' });
    expect(expr).toContain('SET photoKey = :photoKey, photoVersion = :photoVersion');
    expect(expr).toContain('#ver = if_not_exists(#ver, :zero) + :one');
    expect(values[':photoKey']).toBe(`tenants/${T}/media/photos/${out.photoVersion}.png`);
    expect(values[':photoVersion']).toBe(out.photoVersion);
  });

  it('#2842: completing a linked user photo writes one neutral S3 object and updates USER + STAFF atomically with version/link fences', async () => {
    const { service, storage, db } = setup(
      { userId: 'user-1', staffId: 'staff-1', version: 3 },
      {
        'USER#user-1': { userId: 'user-1', staffId: 'staff-1', version: 3 },
        'STAFF#staff-1': { staffId: 'staff-1', userId: 'user-1', employmentStatus: 'active', version: 2 },
      },
    );
    const out = await service.complete(user, { key: userKey }, self);
    expect(storage.put).toHaveBeenCalledTimes(2); // 1 full + 1 96px thumbnail under media/photos/
    expect(db.updateItem).not.toHaveBeenCalled();
    expect(db.transactWrite).toHaveBeenCalledTimes(1);
    const items = db.transactWrite.mock.calls[0][1];
    expect(items).toHaveLength(2);
    expect(items.map((i: { Update: { Key: { entityKey: string } } }) => i.Update.Key.entityKey)).toEqual(['USER#user-1', 'STAFF#staff-1']);
    const expectedKey = `tenants/${T}/media/photos/${out.photoVersion}.png`;
    expect(items[0].Update.ConditionExpression).toContain('#ver_p = :ver_p');
    expect(items[0].Update.ConditionExpression).toContain('#link_p = :link_p');
    expect(items[0].Update.ExpressionAttributeValues[':ver_p']).toBe(3);
    expect(items[0].Update.ExpressionAttributeValues[':link_p']).toBe('staff-1');
    expect(items[1].Update.ConditionExpression).toContain('#ver_c = :ver_c');
    expect(items[1].Update.ConditionExpression).toContain('#link_c = :link_c');
    expect(items[1].Update.ExpressionAttributeValues[':ver_c']).toBe(2);
    expect(items[1].Update.ExpressionAttributeValues[':link_c']).toBe('user-1');
    for (const item of items) {
      expect(item.Update.ExpressionAttributeValues[':photoKey']).toBe(expectedKey);
      expect(item.Update.ExpressionAttributeValues[':photoVersion']).toBe(out.photoVersion);
      expect(item.Update.UpdateExpression).toContain('#ver = if_not_exists(#ver, :zero) + :one');
    }
  });

  it('#2842: completing a linked staff photo updates STAFF + USER atomically in one transaction', async () => {
    const staffUploadKey = `photo-upload/${T}/staff/staff-1/${V}.png`;
    const { service, db } = setup(
      { staffId: 'staff-1', userId: 'user-1', employmentStatus: 'active', version: 1 },
      {
        'STAFF#staff-1': { staffId: 'staff-1', userId: 'user-1', employmentStatus: 'active', version: 1 },
        'USER#user-1': { userId: 'user-1', staffId: 'staff-1', version: 1 },
      },
    );
    const out = await service.complete(staff, { key: staffUploadKey }, self);
    expect(out.photoUrl).toBe(`/staff/staff-1/photo?v=${out.photoVersion}`);
    expect(db.transactWrite).toHaveBeenCalledTimes(1);
    const items = db.transactWrite.mock.calls[0][1];
    expect(items.map((i: { Update: { Key: { entityKey: string } } }) => i.Update.Key.entityKey)).toEqual(['STAFF#staff-1', 'USER#user-1']);
  });

  it('#2842: a one-sided or mismatched link refuses with 409 PHOTO_LINK_CONFLICT and writes nothing', async () => {
    const { service, db } = setup(
      { userId: 'user-1', staffId: 'staff-1' },
      { 'USER#user-1': { userId: 'user-1', staffId: 'staff-1' }, 'STAFF#staff-1': { staffId: 'staff-1', userId: 'someone-else' } },
    );
    const err = await service.complete(user, { key: userKey }, self).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'PHOTO_LINK_CONFLICT' });
    expect(db.transactWrite).not.toHaveBeenCalled();
    expect(db.updateItem).not.toHaveBeenCalled();
  });

  it('#2842: uploading on a USER linked to an archived/terminated STAFF updates USER with a ConditionCheck fencing STAFF against reactivation', async () => {
    const { service, db } = setup(
      { userId: 'user-1', staffId: 'staff-1', version: 2 },
      {
        'USER#user-1': { userId: 'user-1', staffId: 'staff-1', version: 2 },
        'STAFF#staff-1': {
          staffId: 'staff-1',
          userId: 'user-1',
          employmentStatus: 'terminated',
          archivedAt: '2026-12-01T00:00:00Z',
          version: 4,
        },
      },
    );
    await service.complete(user, { key: userKey }, self);
    expect(db.updateItem).not.toHaveBeenCalled();
    expect(db.transactWrite).toHaveBeenCalledTimes(1);
    const items = db.transactWrite.mock.calls[0][1];
    expect(items).toHaveLength(2);
    expect(items[0].Update.Key.entityKey).toBe('USER#user-1');
    expect(items[1].ConditionCheck).toMatchObject({
      Key: { tenantId: T, entityKey: 'STAFF#staff-1' },
      ExpressionAttributeNames: { '#ver_f': 'version', '#link_f': 'userId' },
      ExpressionAttributeValues: { ':ver_f': 4, ':link_f': 'user-1', ':active_f': 'active' },
    });
    expect(items[1].ConditionCheck.ConditionExpression).toContain(
      'attribute_not_exists(employmentStatus) OR employmentStatus <> :active_f OR attribute_exists(archivedAt)',
    );
  });

  it('#2842: mid-flight STAFF reactivation cancels the USER photo transaction with 409 PHOTO_CONFLICT', async () => {
    const { service, db } = setup(
      { userId: 'user-1', staffId: 'staff-1', version: 2 },
      {
        'USER#user-1': { userId: 'user-1', staffId: 'staff-1', version: 2 },
        'STAFF#staff-1': { staffId: 'staff-1', userId: 'user-1', employmentStatus: 'on_leave', version: 3 },
      },
    );
    db.transactWrite.mockRejectedValueOnce(
      Object.assign(new Error('Transaction cancelled'), {
        name: 'TransactionCanceledException',
        CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }],
      }),
    );
    await expect(service.complete(user, { key: userKey }, self)).rejects.toMatchObject({
      status: 409,
      response: { code: 'PHOTO_CONFLICT' },
    });
  });

  it('#2842: conditional transaction cancellation maps to 409 PHOTO_CONFLICT and throttling maps to 503', async () => {
    const conflict = setup({ userId: 'user-1', version: 1 });
    conflict.db.updateItem.mockRejectedValueOnce(Object.assign(new Error('cond'), { name: 'ConditionalCheckFailedException' }));
    await expect(conflict.service.complete(user, { key: userKey }, self)).rejects.toMatchObject({
      status: 409,
      response: { code: 'PHOTO_CONFLICT' },
    });

    const throttled = setup({ userId: 'user-1', version: 1 });
    throttled.db.updateItem.mockRejectedValue(Object.assign(new Error('slow'), { name: 'ProvisionedThroughputExceededException' }));
    await expect(throttled.service.complete(user, { key: userKey }, self)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('the key the upload URL signs is never stored or served: the checked bytes go to a new key', async () => {
    const { service, storage, db } = setup();
    await service.complete(user, { key: userKey }, self);
    const written = storage.put.mock.calls.map((c: unknown[]) => c[1]);
    expect(written).not.toContain(userKey);
    expect(db.updateItem.mock.calls[0][4][':photoKey']).not.toBe(userKey);
    expect(written[0]).toBe(db.updateItem.mock.calls[0][4][':photoKey']);
  });

  it.each([
    ['another user', `photo-upload/${T}/users/user-2/${V}.png`],
    ['another tenant', `photo-upload/tenant-2/users/user-1/${V}.png`],
    ['the staff prefix', `photo-upload/${T}/staff/user-1/${V}.png`],
    ['a path escape', `photo-upload/${T}/users/user-1/../x/${V}.png`],
    ['a non-photo extension', `photo-upload/${T}/users/user-1/${V}.gif`],
    ['a stored photo, which is never an upload', `tenants/${T}/users/user-1/photo/${V}.png`],
  ])('refuses a key under %s', async (_label, key) => {
    const { service, storage, db } = setup();
    await expect(service.complete(user, { key }, self)).rejects.toBeInstanceOf(BadRequestException);
    expect(storage.head).not.toHaveBeenCalled();
    expect(db.updateItem).not.toHaveBeenCalled();
  });

  it('refuses when nothing was uploaded', async () => {
    const { service, storage } = setup();
    storage.head.mockResolvedValue(null);
    await expect(service.complete(user, { key: userKey }, self)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses a stored object of the wrong type', async () => {
    const { service, storage, db } = setup();
    storage.head.mockResolvedValue({ contentType: 'text/html', contentLength: 10 });
    await expect(service.complete(user, { key: userKey }, self)).rejects.toBeInstanceOf(UnsupportedMediaTypeException);
    storage.head.mockResolvedValue({ contentType: 'image/jpeg', contentLength: 10 });
    await expect(service.complete(user, { key: userKey }, self)).rejects.toBeInstanceOf(UnsupportedMediaTypeException);
    expect(db.updateItem).not.toHaveBeenCalled();
  });

  it('refuses a stored object over 2 MB', async () => {
    const { service, storage, db } = setup();
    storage.head.mockResolvedValue({ contentType: 'image/png', contentLength: PROFILE_PHOTO_MAX_BYTES + 1 });
    await expect(service.complete(user, { key: userKey }, self)).rejects.toBeInstanceOf(PayloadTooLargeException);
    expect(db.updateItem).not.toHaveBeenCalled();
  });

  it('#1777: a clean photo is copied as is to the new key and gets a 96px square copy beside it', async () => {
    const { service, storage, db } = setup();
    await service.complete(user, { key: userKey }, self);
    expect(storage.put).toHaveBeenCalledTimes(2);
    const newKey = db.updateItem.mock.calls[0][4][':photoKey'];
    expect(storage.put.mock.calls[0]).toEqual(['jwt', newKey, png, 'image/png']);
    const [jwt, key, body, type] = storage.put.mock.calls[1];
    expect([jwt, key, type]).toEqual(['jwt', newKey.replace(/\.png$/, '.w96.jpg'), 'image/jpeg']);
    const meta = await sharp(body).metadata();
    expect([meta.format, meta.width, meta.height]).toEqual(['jpeg', 96, 96]);
  });

  it('#1777: a phone photo with GPS is rewritten upright without its metadata before the key is stored', async () => {
    const { service, storage, db } = setup();
    const key = `photo-upload/${T}/users/user-1/${V}.jpg`;
    storage.head.mockResolvedValue({ contentType: 'image/jpeg', contentLength: gpsJpeg.length });
    storage.get.mockResolvedValue({ bytes: gpsJpeg, contentType: 'image/jpeg' });
    await service.complete(user, { key }, self);
    const [, rewrittenKey, body, type] = storage.put.mock.calls[0];
    expect(rewrittenKey).toBe(db.updateItem.mock.calls[0][4][':photoKey']);
    expect(rewrittenKey).not.toBe(key);
    expect(type).toBe('image/jpeg');
    const meta = await sharp(body).metadata();
    expect(meta.exif).toBeUndefined();
    expect([meta.width, meta.height]).toEqual([240, 320]);
    expect((body as Buffer).includes(Buffer.from('PhoneCo'))).toBe(false);
    expect(storage.put.mock.calls[1][1]).toBe((rewrittenKey as string).replace(/\.jpg$/, '.w96.jpg'));
    expect(storage.put.mock.invocationCallOrder[0]).toBeLessThan(db.updateItem.mock.invocationCallOrder[0]);
  });

  it('#1777: bytes that are not the named type, or an image that will not decode, are refused and nothing is stored', async () => {
    const { service, storage, db } = setup();
    storage.get.mockResolvedValue({ bytes: Buffer.from('<svg onload=alert(1)>'), contentType: 'image/png' });
    await expect(service.complete(user, { key: userKey }, self)).rejects.toMatchObject({ response: { code: 'PHOTO_TYPE_NOT_ALLOWED' } });
    storage.get.mockResolvedValue({ bytes: Buffer.concat([png.subarray(0, 8), Buffer.alloc(40, 1)]), contentType: 'image/png' });
    await expect(service.complete(user, { key: userKey }, self)).rejects.toMatchObject({ response: { code: 'PHOTO_UNREADABLE' } });
    expect(storage.put).not.toHaveBeenCalled();
    expect(db.updateItem).not.toHaveBeenCalled();
  });

  it('#1777: a failed 96px write still stores the photo; a failed save of the photo does not', async () => {
    const ok = setup();
    ok.storage.put.mockImplementation(async (_j: string, key: string) => {
      if (key.endsWith('.w96.jpg')) throw Object.assign(new Error('slow'), { name: 'SlowDown' });
    });
    await expect(ok.service.complete(user, { key: userKey }, self)).resolves.toHaveProperty('photoVersion');
    expect(ok.db.updateItem).toHaveBeenCalled();

    const bad = setup();
    bad.storage.head.mockResolvedValue({ contentType: 'image/jpeg', contentLength: 10 });
    bad.storage.get.mockResolvedValue({ bytes: gpsJpeg, contentType: 'image/jpeg' });
    bad.storage.put.mockRejectedValue(new Error('denied'));
    await expect(bad.service.complete(user, { key: `photo-upload/${T}/users/user-1/${V}.jpg` }, self)).rejects.toThrow('denied');
    expect(bad.db.updateItem).not.toHaveBeenCalled();
  });

  it("refuses to complete another user's photo without TenantAdmin", async () => {
    const { service } = setup();
    await expect(service.complete(user, { key: userKey }, other)).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('ProfilePhotoService — remove and read (R4B-6 BA5)', () => {
  it('remove clears the key and version', async () => {
    const { service, db } = setup({ userId: 'user-1', photoKey: servedKey, photoVersion: V });
    await service.remove(user, self);
    expect(db.updateItem.mock.calls[0][3]).toContain('REMOVE photoKey, photoVersion');
  });

  it('remove with no photo writes nothing', async () => {
    const { service, db } = setup();
    await service.remove(user, self);
    expect(db.updateItem).not.toHaveBeenCalled();
    expect(db.transactWrite).not.toHaveBeenCalled();
  });

  it('#2842: remove on a linked user/staff pair clears both records atomically even if only one side held photoKey', async () => {
    const { service, db } = setup(
      { staffId: 'staff-1', userId: 'user-1' },
      {
        'STAFF#staff-1': { staffId: 'staff-1', userId: 'user-1' },
        'USER#user-1': { userId: 'user-1', staffId: 'staff-1', photoKey: servedKey, photoVersion: V },
      },
    );
    await service.remove(staff, self);
    expect(db.updateItem).not.toHaveBeenCalled();
    expect(db.transactWrite).toHaveBeenCalledTimes(1);
    const items = db.transactWrite.mock.calls[0][1];
    expect(items.map((i: { Update: { Key: { entityKey: string } } }) => i.Update.Key.entityKey)).toEqual(['STAFF#staff-1', 'USER#user-1']);
    for (const item of items) {
      expect(item.Update.UpdateExpression).toContain('REMOVE photoKey, photoVersion');
    }
  });

  it('read returns the bytes and the current version', async () => {
    const { service, storage } = setup({ userId: 'user-1', photoKey: servedKey, photoVersion: V });
    const image = await service.read(user, self);
    expect(image).toEqual({ bytes: png, contentType: 'image/png', version: V });
    expect(storage.get).toHaveBeenCalledWith('jwt', servedKey);
  });

  it('#1777: size=96 serves the copy with its own ETag variant; without a copy it falls back to the full photo', async () => {
    const thumb = Buffer.from([1, 2, 3]);
    const { service, storage } = setup({ userId: 'user-1', photoKey: servedKey, photoVersion: V });
    storage.get.mockImplementation(async (_jwt: string, key: string) => (key === thumbKey ? { bytes: thumb, contentType: 'image/jpeg' } : { bytes: png, contentType: 'image/png' }));
    expect(await service.read(user, self, '96')).toEqual({ bytes: thumb, contentType: 'image/jpeg', version: V, variant: 'w96' });
    storage.get.mockImplementation(async (_jwt: string, key: string) => (key === thumbKey ? null : { bytes: png, contentType: 'image/png' }));
    expect(await service.read(user, self, '96')).toEqual({ bytes: png, contentType: 'image/png', version: V });
  });

  describe('against storage that answers 403 for a file that is not there', () => {
    const bucket = process.env.PDF_ASSETS_BUCKET;
    beforeAll(() => {
      process.env.PDF_ASSETS_BUCKET = 'bucket';
    });
    afterAll(() => {
      if (bucket === undefined) delete process.env.PDF_ASSETS_BUCKET;
      else process.env.PDF_ASSETS_BUCKET = bucket;
    });

    const readingFrom = (present: string[]) => {
      const storage = new TenantObjectStorageService();
      const send = jest.fn(async (command: { input: { Key: string } }) => {
        if (!present.includes(command.input.Key)) {
          throw Object.assign(new Error('AccessDenied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
        }
        return { Body: { transformToByteArray: async () => png }, ContentType: 'image/png' };
      });
      jest.spyOn(storage, 'client').mockResolvedValue({ send } as never);
      const { db } = setup({ userId: 'user-1', photoKey: servedKey, photoVersion: V });
      return new ProfilePhotoService(db as any, storage);
    };

    it('size=96 serves the full photo when the copy was never made', async () => {
      await expect(readingFrom([servedKey]).read(user, self, '96')).resolves.toEqual({ bytes: png, contentType: 'image/png', version: V });
    });

    it.each([undefined, '96' as const])('a photo that is gone is 404 (size %s)', async (size) => {
      await expect(readingFrom([]).read(user, self, size)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  it('#1777: the 96px copy has the same access rule as the photo', async () => {
    const { service, storage } = setup({ userId: 'user-1', photoKey: servedKey, photoVersion: V });
    await expect(service.read(user, other, '96')).rejects.toBeInstanceOf(ForbiddenException);
    expect(storage.get).not.toHaveBeenCalled();
  });

  it('read is 404 without a photo, and 403 on another user without TenantAdmin', async () => {
    await expect(setup().service.read(user, self)).rejects.toBeInstanceOf(NotFoundException);
    await expect(setup({ userId: 'user-1', photoKey: servedKey, photoVersion: V }).service.read(user, other)).rejects.toBeInstanceOf(ForbiddenException);
  });
});
