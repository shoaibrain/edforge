import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { ZodValidationPipe } from 'nestjs-zod';
import { StudentsController } from '../microservices/academics/src/students/students.controller';
import { InvoicesController } from '../microservices/finance/src/invoices/invoices.controller';
import { CredentialsController } from '../microservices/identity/src/credentials/credentials.controller';
import { StaffTrainingsController } from '../microservices/identity/src/staff-trainings/staff-trainings.controller';

type Ctor = new (...args: never[]) => unknown;

/** The class Nest's global ZodValidationPipe receives for the handler's @Body() parameter. */
function bodyType(controller: Ctor, method: string, bodyIndex: number): Ctor {
  return Reflect.getMetadata('design:paramtypes', controller.prototype, method)[bodyIndex];
}

function check(controller: Ctor, method: string, bodyIndex: number, body: unknown): unknown {
  return new ZodValidationPipe().transform(body, { type: 'body', metatype: bodyType(controller, method, bodyIndex) });
}

describe('request bodies that used to reach the handler unchecked', () => {
  describe('POST /academics/students/import/iemis', () => {
    const ok = { schoolId: 's-1', students: [{ firstName: 'A' }] };
    it('accepts a normal body', () => expect(check(StudentsController, 'importStudentsIemis', 0, ok)).toEqual(ok));
    it.each([
      ['no body', undefined],
      ['no students', { schoolId: 's-1' }],
      ['students not an array', { schoolId: 's-1', students: 'x' }],
      ['a row that is not an object', { schoolId: 's-1', students: ['x'] }],
      ['no school', { students: [] }],
      ['dryRun not a boolean', { ...ok, dryRun: 'yes' }],
      ['more than 1000 rows', { schoolId: 's-1', students: Array.from({ length: 1001 }, () => ({})) }],
    ])('refuses %s with 400', (_label, body) => {
      expect(() => check(StudentsController, 'importStudentsIemis', 0, body)).toThrow(BadRequestException);
    });
  });

  describe('POST /academics/students/:id/link-guardian', () => {
    const ok = { userId: 'u-1', guardianEmail: 'g@example.org' };
    it('accepts a normal body', () => expect(check(StudentsController, 'linkGuardianToUser', 1, ok)).toEqual(ok));
    it.each([
      ['no body', undefined],
      ['no email', { userId: 'u-1' }],
      ['no user', { guardianEmail: 'g@example.org' }],
      ['an email that is not text', { userId: 'u-1', guardianEmail: 5 }],
    ])('refuses %s with 400', (_label, body) => {
      expect(() => check(StudentsController, 'linkGuardianToUser', 1, body)).toThrow(BadRequestException);
    });
  });

  describe('finance bulk invoice routes', () => {
    it('bulk-issue needs a non-empty list of ids', () => {
      expect(check(InvoicesController, 'bulkIssue', 1, { invoiceIds: ['i-1'] })).toEqual({ invoiceIds: ['i-1'] });
      for (const body of [undefined, {}, { invoiceIds: 'i-1' }, { invoiceIds: [] }, { invoiceIds: [1] }]) {
        expect(() => check(InvoicesController, 'bulkIssue', 1, body)).toThrow(BadRequestException);
      }
    });
    it('bulk-cancel-drafts keeps its optional fields typed', () => {
      expect(check(InvoicesController, 'bulkCancelDrafts', 1, {})).toEqual({});
      expect(check(InvoicesController, 'bulkCancelDrafts', 1, { olderThanDays: 30, dryRun: false })).toEqual({ olderThanDays: 30, dryRun: false });
      for (const body of [{ olderThanDays: -1 }, { olderThanDays: 1.5 }, { dryRun: 'false' }, { academicYear: { $ne: 1 } }]) {
        expect(() => check(InvoicesController, 'bulkCancelDrafts', 1, body)).toThrow(BadRequestException);
      }
    });
  });

  describe('staff credentials and trainings (TenantAdmin)', () => {
    it.each([
      [CredentialsController, 'createCredential', 1],
      [CredentialsController, 'updateCredential', 2],
      [CredentialsController, 'verifyCredential', 2],
      [StaffTrainingsController, 'createTraining', 1],
    ] as const)('%#: refuses a body that is not an object of the schema', (controller, method, index) => {
      expect(() => check(controller as unknown as Ctor, method, index, 'not an object')).toThrow(BadRequestException);
    });
  });
});
