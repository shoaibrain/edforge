/**
 * ACAD-6.B03 (#1261.3): family search over DynamoDB Local, past the first
 * page of every read. 1,050 students on the roster and 1,100 family member
 * rows in the tenant (some for another school) are read in full: a phone typed
 * in another format finds the family whose children sit on the last pages,
 * with every child and a guardian listed once; another school's family is
 * never returned; a child in no family is a household of one. The families
 * list with `include=members` (W1C-2.7, #1556) carries the same household.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { BatchWriteCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { FamilySearchService } from '../../microservices/academics/src/families/family-search';
import { FamiliesService } from '../../microservices/academics/src/families/families.service';
import { GuardianDirectoryService } from '../../microservices/academics/src/students/guardian-directory';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { createStudentEntity } from '../../microservices/academics/src/common/entities/student.entity';
import { createFamilyEntity, createFamilyMemberEntity } from '../../microservices/academics/src/common/entities/family.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('family search (DynamoDB Local, ACAD-6.B03)', () => {
  const table = uniqueTableName('family-search');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const otherSchool = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME };
  const ctx = { tenantId, userId: 'fixture-office', email: 'office', jwtToken: 'jwt', role: 'User' } as any;
  const meta = { createdAt: 'now', updatedAt: 'now', createdBy: 's', updatedBy: 's', version: 1 };
  const filler = Array.from({ length: 1050 }, () => randomUUID());
  const [elder, younger, loner] = [filler[1047], filler[1048], filler[1049]];
  const familyId = randomUUID();
  const otherFamily = randomUUID();
  let search: FamilySearchService;
  let familiesService: FamiliesService;

  async function put(items: unknown[]) {
    for (let i = 0; i < items.length; i += 25) {
      await client.send(new BatchWriteCommand({ RequestItems: { [table]: items.slice(i, i + 25).map((Item) => ({ PutRequest: { Item: JSON.parse(JSON.stringify(Item)) } })) } }));
    }
  }

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    for (const level of ['log', 'debug'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    const mother = { relationship: 'mother', firstName: 'Sita', lastName: 'Gurung', isPrimary: true, hasPortalAccess: false, canPickup: true };
    const students = filler.map((id, i) => {
      const special = id === elder || id === younger;
      return createStudentEntity(tenantId, id, schoolId, {
        schoolId, primarySchoolId: schoolId, studentNumber: `S-${i}`, status: id === younger ? 'withdrawn' : 'active', currentGradeLevel: special ? (id === elder ? '7' : '4') : '1',
        dateOfBirth: '2015-01-01', gender: 'F', ...meta,
        firstName: id === elder ? 'Asha' : id === younger ? 'Bina' : id === loner ? 'Chandra' : `Kid${i}`,
        lastName: special ? 'Zz Gurung' : id === loner ? 'Zz Thapa' : `Filler${String(i).padStart(4, '0')}`,
        guardians: special ? [{ ...mother, guardianId: randomUUID(), phone: id === elder ? '9801234567' : '980-123-4567' }] : [],
      } as any);
    });
    const families = [
      createFamilyEntity(tenantId, familyId, schoolId, { name: 'Gurung family', primaryContact: { name: 'Sita Gurung' } as any, createdBy: 's' }),
      createFamilyEntity(tenantId, otherFamily, otherSchool, { name: 'Gurung family', primaryContact: { name: 'Sita Gurung' } as any, createdBy: 's' }),
    ];
    const otherKids = Array.from({ length: 1098 }, () => randomUUID());
    const members = [
      ...otherKids.map((id) => createFamilyMemberEntity(tenantId, otherFamily, id, { studentName: 'x', addedBy: 's' })),
      createFamilyMemberEntity(tenantId, familyId, elder, { studentName: 'Asha Zz Gurung', addedBy: 's' }),
      createFamilyMemberEntity(tenantId, familyId, younger, { studentName: 'Bina Zz Gurung', addedBy: 's' }),
    ];
    await put([...students, ...families, ...members]);
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    jest.spyOn(ddb, 'getSystemClient').mockReturnValue(client);
    const dataScope: any = { resolveScope: async () => ({ type: 'school', role: 'Staff' }) };
    search = new FamilySearchService(ddb, dataScope, new GuardianDirectoryService(ddb, dataScope));
    familiesService = new FamiliesService(ddb);
  });

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw.destroy();
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    jest.restoreAllMocks();
  });

  it('a phone typed with the country code finds the family on the last pages, every child and the mother once', async () => {
    const page = await search.search(schoolId, { q: '+977 980 123 4567' }, ctx);
    expect(page.total).toBe(1);
    const [h] = page.items;
    expect(h.family).toMatchObject({ id: familyId, name: 'Gurung family' });
    expect(h.matchedOn).toEqual(['guardian_phone']);
    expect(h.children.map((c) => [c.firstName, c.gradeLevel, c.status])).toEqual([['Asha', '7', 'active'], ['Bina', '4', 'withdrawn']]);
    expect(h.guardians).toHaveLength(1);
    expect(h.guardians[0].students).toHaveLength(2);
  });

  it('a family name search returns only this school\'s family', async () => {
    const page = await search.search(schoolId, { q: 'gurung family' }, ctx);
    expect(page.items.map((i) => i.family?.id)).toEqual([familyId]);
  });

  it('a child in no family is a household of one; a student number finds a child', async () => {
    const page = await search.search(schoolId, { q: 'Chandra' }, ctx);
    expect(page.items).toEqual([expect.objectContaining({ family: null, matchedOn: ['child_name'], children: [expect.objectContaining({ studentId: loner })] })]);
    expect((await search.search(schoolId, { q: 'S-1049' }, ctx)).items[0].matchedOn).toEqual(['student_number']);
  });

  it('the families list with members embeds each family\'s children and guardians as the search does (W1C-2.7)', async () => {
    const page = await familiesService.listFamilies(schoolId, {}, ctx);
    const items = await search.withMembers(schoolId, page.items, ctx);
    expect(items).toHaveLength(1);
    const [f] = items;
    expect(f).toMatchObject({ id: familyId, name: 'Gurung family' });
    expect(f.children!.map((c) => [c.studentId, c.gradeLevel, c.status])).toEqual([[elder, '7', 'active'], [younger, '4', 'withdrawn']]);
    expect(f.guardians).toHaveLength(1);
    expect(f.guardians![0].students).toHaveLength(2);
  });
});
