/**
 * R4B-6 / R4B-7 / R4B-8 — school address coordinates + landmark, list logo
 * fields, archive transitions and the setup-school purge entry point.
 */

import { ConflictException, ForbiddenException, BadRequestException } from '@nestjs/common';
import { schoolStatusFilterSchema, transitionSchoolStatusSchema, updateSchoolSchema } from '@aibrains/shared-types';
import { SchoolsService, schoolEntityToDto } from './schools.service';
import { schoolAddressDtoToEntity, schoolAddressEntityToDto, type School } from '../common/entities/school.entity';
import type { RequestContext } from '../common/entities/base.entity';

const T = 'tenant-1';
const SID = '3c28654f-c623-449b-8211-67c729784d37';
const LOGO_UUID = '9b2f7a7e-1c3d-4e5f-8a9b-0c1d2e3f4a5b';

const admin: RequestContext = { userId: 'admin-1', tenantId: T, email: 'a@example.test', globalRole: 'TenantAdmin', jwtToken: 'jwt' };

function school(overrides: Partial<School> = {}): School {
  return {
    tenantId: T,
    entityKey: `SCHOOL#${SID}`,
    entityType: 'SCHOOL',
    schoolId: SID,
    schoolCode: 'SCH1',
    name: 'School One',
    schoolType: 'private',
    gradeRange: { start: '1', end: '10' },
    status: 'active',
    timezone: 'Asia/Kathmandu',
    locale: 'ne-NP',
    academicCalendarType: 'annual',
    calendarSystem: 'bikram_sambat',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    createdBy: 'system',
    updatedBy: 'system',
    version: 1,
    ...overrides,
  } as School;
}

function build() {
  const db = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(),
    query: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    updateItem: jest.fn().mockImplementation(async () => school()),
    firstMatch: jest.fn().mockResolvedValue(undefined),
  };
  const events = { publishSchoolUpdated: jest.fn().mockResolvedValue(undefined) };
  const audited = { emit: jest.fn().mockResolvedValue(undefined) };
  const roles = { getUserRoles: jest.fn().mockResolvedValue({ schoolRoles: [] }) };
  const purge = { purge: jest.fn() };
  const service = new SchoolsService(db as any, events as any, audited as any, {} as any, roles as any, purge as any);
  return { service, db, events, audited, roles, purge };
}

describe('R4B-6 — school address coordinates and landmark', () => {
  const dto = {
    street1: 'Lakeside Road',
    country: 'NPL',
    district: 'Kaski',
    province: 'Gandaki',
    wardNumber: '6',
    landmark: 'Behind the ward office',
    latitude: 28.2096,
    longitude: 83.9856,
  };

  it('nests latitude/longitude into coordinates{} on write and flattens them back on read', () => {
    const entity = schoolAddressDtoToEntity(dto);
    expect(entity).toEqual({
      street1: 'Lakeside Road',
      country: 'NPL',
      district: 'Kaski',
      province: 'Gandaki',
      wardNumber: '6',
      landmark: 'Behind the ward office',
      coordinates: { latitude: 28.2096, longitude: 83.9856 },
    });
    expect(schoolAddressEntityToDto(entity)).toEqual(dto);
  });

  it('round-trips through schoolEntityToDto', () => {
    const out = schoolEntityToDto(school({ address: schoolAddressDtoToEntity(dto) }));
    expect(out.address).toEqual(dto);
  });

  it('reads rows written before the mapping, which stored the flat fields as-is', () => {
    const legacy = { street1: 'Old Road', latitude: 27.7, longitude: 85.3 } as never;
    expect(schoolAddressEntityToDto(legacy)).toEqual({ street1: 'Old Road', latitude: 27.7, longitude: 85.3 });
  });

  it('drops a lone coordinate rather than storing half a location', () => {
    expect(schoolAddressDtoToEntity({ street1: 'X', latitude: 10 })).toEqual({ street1: 'X' });
  });

  it('trims landmark and caps it at 120 characters', () => {
    const ok = updateSchoolSchema.safeParse({ address: { street1: 'X', country: 'GBR', landmark: '  Near the temple  ' } });
    expect(ok.success && ok.data.address?.landmark).toBe('Near the temple');
    expect(updateSchoolSchema.safeParse({ address: { street1: 'X', country: 'GBR', landmark: 'a'.repeat(121) } }).success).toBe(false);
  });

  it('updateSchool stores the mapped address', async () => {
    const { service, db } = build();
    db.getItem.mockResolvedValue(school());
    await service.updateSchool(SID, { address: dto } as never, admin);
    const values = db.updateItem.mock.calls[0][4];
    expect(values[':address']).toEqual(expect.objectContaining({ coordinates: { latitude: 28.2096, longitude: 83.9856 }, landmark: 'Behind the ward office' }));
    expect(values[':address'].latitude).toBeUndefined();
  });
});

describe('R4B-7 / R4B-8 — GET /schools', () => {
  const rows = [
    school({ schoolId: 'a', status: 'active', branding: { logoS3Key: `tenants/${T}/schools/a/branding/logo/${LOGO_UUID}.png` } }),
    school({ schoolId: 'b', status: 'archived' }),
    school({ schoolId: 'c', status: 'setup', logoUrl: 'https://cdn.example.test/legacy.png' }),
  ];

  it('hides archived schools by default', async () => {
    const { service, db } = build();
    db.query.mockResolvedValue({ items: rows, hasMore: false });
    const out = await service.listSchools(admin, 50);
    expect(out.items.map((s) => s.schoolId)).toEqual(['a', 'c']);
  });

  it('?status= names the statuses to include, archived among them', async () => {
    const { service, db } = build();
    db.query.mockResolvedValue({ items: rows, hasMore: false });
    const out = await service.listSchools(admin, 50, undefined, ['archived', 'setup']);
    expect(out.items.map((s) => s.schoolId)).toEqual(['b', 'c']);
  });

  it('gives an uploaded logo a version and a cacheable URL, from the stored key alone', async () => {
    const { service, db } = build();
    db.query.mockResolvedValue({ items: rows, hasMore: false });
    const [a, c] = (await service.listSchools(admin, 50)).items;
    expect(a.logoVersion).toBe(LOGO_UUID);
    expect(a.logoUrl).toBe(`/schools/a/logo?v=${LOGO_UUID}`);
    expect(c.logoVersion).toBeUndefined();
    expect(c.logoUrl).toBe('https://cdn.example.test/legacy.png');
    expect(db.getItem).not.toHaveBeenCalled();
  });

  it('validates the status filter', () => {
    expect(schoolStatusFilterSchema.parse('active, archived,active')).toEqual(['active', 'archived']);
    expect(schoolStatusFilterSchema.safeParse('active,bogus').success).toBe(false);
    expect(schoolStatusFilterSchema.safeParse(',').success).toBe(false);
  });
});

describe('R4B-8 — archive transitions', () => {
  it('types the status body', () => {
    expect(transitionSchoolStatusSchema.safeParse({ status: 'archived' }).success).toBe(true);
    expect(transitionSchoolStatusSchema.safeParse({ status: 'gone' }).success).toBe(false);
  });

  it.each(['active', 'suspended', 'inactive'] as const)('archives a %s school and remembers where it came from', async (from) => {
    const { service, db, audited } = build();
    db.getItem.mockResolvedValue(school({ status: from }));
    await service.transitionStatus(SID, 'archived', admin);
    const [, , , expr, values, , names] = db.updateItem.mock.calls[0];
    expect(expr).toContain('#statusBeforeArchive = :statusBeforeArchive');
    expect(values).toMatchObject({ ':status': 'archived', ':statusBeforeArchive': from });
    expect(names['#statusBeforeArchive']).toBe('statusBeforeArchive');
    expect(audited.emit).toHaveBeenCalledWith(admin, expect.objectContaining({ action: 'status_change' }));
  });

  it('refuses to archive a setup school (it is deleted instead)', async () => {
    const { service, db } = build();
    db.getItem.mockResolvedValue(school({ status: 'setup' }));
    await expect(service.transitionStatus(SID, 'archived', admin)).rejects.toThrow(BadRequestException);
  });

  it('unarchives to the previous status or to inactive, and nowhere else', async () => {
    const { service, db } = build();
    db.getItem.mockResolvedValue(school({ status: 'archived', statusBeforeArchive: 'active' }));
    await service.transitionStatus(SID, 'active', admin);
    expect(db.updateItem.mock.calls[0][3]).toContain('REMOVE #statusBeforeArchive');
    await service.transitionStatus(SID, 'inactive', admin);
    await expect(service.transitionStatus(SID, 'suspended', admin)).rejects.toThrow(BadRequestException);
  });

  it('unarchives a school with no recorded previous status only to inactive', async () => {
    const { service, db } = build();
    db.getItem.mockResolvedValue(school({ status: 'archived' }));
    await expect(service.transitionStatus(SID, 'active', admin)).rejects.toThrow(BadRequestException);
    await service.transitionStatus(SID, 'inactive', admin);
  });

  it('lets only a TenantAdmin archive or unarchive', async () => {
    const { service, db } = build();
    const principal = { ...admin, globalRole: 'TenantUser' } as RequestContext;
    db.getItem.mockResolvedValue(school({ status: 'active' }));
    await expect(service.transitionStatus(SID, 'archived', principal)).rejects.toThrow(ForbiddenException);
    db.getItem.mockResolvedValue(school({ status: 'archived', statusBeforeArchive: 'active' }));
    await expect(service.transitionStatus(SID, 'active', principal)).rejects.toThrow(ForbiddenException);
    expect(db.updateItem).not.toHaveBeenCalled();
  });
});

describe('R4B-8 — DELETE /schools/:schoolId', () => {
  const counts = { identity: 3, roleAssignments: 1, academics: 2, finance: 0, s3Objects: 1 };

  it('dry-runs a setup school when dryRun is absent', async () => {
    const { service, db, purge, events } = build();
    db.getItem.mockResolvedValue(school({ status: 'setup' }));
    purge.purge.mockResolvedValue({ dryRun: true, counts });
    await expect(service.deleteSchool(SID, admin)).resolves.toEqual({ dryRun: true, counts });
    expect(purge.purge).toHaveBeenCalledWith(SID, true, admin);
    expect(events.publishSchoolUpdated).not.toHaveBeenCalled();
  });

  it('purges a setup school only with dryRun=false', async () => {
    const { service, db, purge, events } = build();
    db.getItem.mockResolvedValue(school({ status: 'setup' }));
    purge.purge.mockResolvedValue({ dryRun: false, deleted: true, counts });
    await expect(service.deleteSchool(SID, admin, false)).resolves.toEqual({ dryRun: false, deleted: true, counts });
    expect(purge.purge).toHaveBeenCalledWith(SID, false, admin);
    expect(events.publishSchoolUpdated).toHaveBeenCalledWith(T, SID, ['deleted']);
  });

  it.each(['active', 'suspended', 'inactive', 'closed'] as const)('refuses a purge of a %s school', async (status) => {
    const { service, db, purge } = build();
    db.getItem.mockResolvedValue(school({ status }));
    for (const dryRun of [true, false]) {
      await expect(service.deleteSchool(SID, admin, dryRun)).rejects.toMatchObject({
        response: expect.objectContaining({ code: 'SCHOOL_PURGE_REQUIRES_SETUP' }),
      });
    }
    expect(purge.purge).not.toHaveBeenCalled();
  });

  it('keeps the old active → inactive behaviour when dryRun is absent', async () => {
    const { service, db, purge } = build();
    db.getItem.mockResolvedValue(school({ status: 'active' }));
    await expect(service.deleteSchool(SID, admin)).resolves.toBeUndefined();
    expect(db.updateItem.mock.calls[0][4][':status']).toBe('inactive');
    expect(purge.purge).not.toHaveBeenCalled();
  });

  it('refuses an archived school with SCHOOL_ARCHIVED', async () => {
    const { service, db } = build();
    db.getItem.mockResolvedValue(school({ status: 'archived' }));
    const err = await service.deleteSchool(SID, admin).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'SCHOOL_ARCHIVED' });
  });
});
