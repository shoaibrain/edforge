import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { PROFILE_PHOTO_MAX_BYTES, profilePhotoUploadRequestSchema } from '@aibrains/shared-types';
import { ProfilePhotoService } from './profile-photo.service';
import type { RequestContext } from '../common/entities/base.entity';

const T = 'tenant-1';
const V = '0b6c8f3e-1d2a-4c5b-9e7f-112233445566';
const admin: RequestContext = { userId: 'admin-1', tenantId: T, email: 'a@x.test', globalRole: 'TenantAdmin', jwtToken: 'jwt' };
const self: RequestContext = { userId: 'user-1', tenantId: T, email: 'u@x.test', globalRole: 'TenantUser', jwtToken: 'jwt' };
const other: RequestContext = { userId: 'user-9', tenantId: T, email: 'o@x.test', globalRole: 'TenantUser', jwtToken: 'jwt' };
const userKey = `tenants/${T}/users/user-1/photo/${V}.png`;

function setup(record: Record<string, unknown> | null = { userId: 'user-1' }) {
  const db = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue(record),
    updateItem: jest.fn().mockResolvedValue({}),
  };
  const storage = {
    presignPut: jest.fn().mockResolvedValue('https://s3.test/put'),
    head: jest.fn().mockResolvedValue({ contentType: 'image/png', contentLength: 1000 }),
    get: jest.fn().mockResolvedValue({ bytes: Buffer.from([9]), contentType: 'image/png' }),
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
    expect(out.key).toMatch(new RegExp(`^tenants/${T}/users/user-1/photo/[0-9a-f-]{36}\\.png$`));
    expect(out).toMatchObject({ uploadUrl: 'https://s3.test/put', headers: { 'Content-Type': 'image/png' }, expiresIn: 300 });
    expect(storage.presignPut).toHaveBeenCalledWith('jwt', out.key, 'image/png', 1000, 300);
  });

  it('staff keys live under the staff prefix', async () => {
    const { service } = setup({ staffId: 'staff-1' });
    const out = await service.presign(staff, { contentType: 'image/webp', size: 10 }, admin);
    expect(out.key).toMatch(new RegExp(`^tenants/${T}/staff/staff-1/photo/[0-9a-f-]{36}\\.webp$`));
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
    const linked = setup({ staffId: 'staff-1', userId: 'user-1' });
    await expect(linked.service.presign(staff, { contentType: 'image/png', size: 10 }, self)).resolves.toBeDefined();
    await expect(linked.service.presign(staff, { contentType: 'image/png', size: 10 }, other)).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('ProfilePhotoService — complete (R4B-6 BA5)', () => {
  it('stores the key and its uuid as the version, and returns the versioned URL', async () => {
    const { service, db } = setup();
    const out = await service.complete(user, { key: userKey }, self);
    expect(out).toEqual({ photoVersion: V, photoUrl: `/users/user-1/photo?v=${V}` });
    const [, tenantId, entityKey, expr, values, cond] = db.updateItem.mock.calls[0];
    expect([tenantId, entityKey, cond]).toEqual([T, 'USER#user-1', 'attribute_exists(entityKey)']);
    expect(expr).toContain('SET photoKey = :photoKey, photoVersion = :photoVersion');
    expect(values).toMatchObject({ ':photoKey': userKey, ':photoVersion': V });
  });

  it.each([
    ['another user', `tenants/${T}/users/user-2/photo/${V}.png`],
    ['another tenant', `tenants/tenant-2/users/user-1/photo/${V}.png`],
    ['the staff prefix', `tenants/${T}/staff/user-1/photo/${V}.png`],
    ['a path escape', `tenants/${T}/users/user-1/photo/../x/${V}.png`],
    ['a non-photo extension', `tenants/${T}/users/user-1/photo/${V}.gif`],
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

  it("refuses to complete another user's photo without TenantAdmin", async () => {
    const { service } = setup();
    await expect(service.complete(user, { key: userKey }, other)).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('ProfilePhotoService — remove and read (R4B-6 BA5)', () => {
  it('remove clears the key and version', async () => {
    const { service, db } = setup({ userId: 'user-1', photoKey: userKey, photoVersion: V });
    await service.remove(user, self);
    expect(db.updateItem.mock.calls[0][3]).toContain('REMOVE photoKey, photoVersion');
  });

  it('remove with no photo writes nothing', async () => {
    const { service, db } = setup();
    await service.remove(user, self);
    expect(db.updateItem).not.toHaveBeenCalled();
  });

  it('read returns the bytes and the current version', async () => {
    const { service, storage } = setup({ userId: 'user-1', photoKey: userKey, photoVersion: V });
    const image = await service.read(user, self);
    expect(image).toEqual({ bytes: Buffer.from([9]), contentType: 'image/png', version: V });
    expect(storage.get).toHaveBeenCalledWith('jwt', userKey);
  });

  it('read is 404 without a photo, and 403 on another user without TenantAdmin', async () => {
    await expect(setup().service.read(user, self)).rejects.toBeInstanceOf(NotFoundException);
    await expect(setup({ userId: 'user-1', photoKey: userKey, photoVersion: V }).service.read(user, other)).rejects.toBeInstanceOf(ForbiddenException);
  });
});
