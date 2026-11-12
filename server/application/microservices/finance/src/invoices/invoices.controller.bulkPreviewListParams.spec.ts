/**
 * GET invoices/bulk-preview list params (studentIds, gradeLevels,
 * feeStructureIds): comma-separated, repeated, or both. The shapes below are
 * what Express's qs parser hands the controller for each query string.
 */

import { BadRequestException } from '@nestjs/common';
import { JobsDispatcherService } from '../bulk-ops/jobs-dispatcher.service';
import { InvoicesController, parseListQuery } from './invoices.controller';

const SCHOOL_ID = 'school-uuid';
const req = { headers: { authorization: 'Bearer jwt' }, ip: '10.0.0.1' } as any;
const tenant = { userId: 'user-1', tenantId: 'tenant-uuid', email: 'op@test.com', globalRole: 'TenantAdmin' } as any;

function makeController() {
  const invoicesService = { bulkPreview: jest.fn().mockResolvedValue({ studentCount: 0 }) };
  const controller = new InvoicesController(
    invoicesService as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    new JobsDispatcherService({}),
  );
  return { controller, invoicesService };
}

type ListParams = { studentIds?: unknown; gradeLevels?: unknown; feeStructureIds?: unknown };

const call = (controller: InvoicesController, selectionMode: string, q: ListParams) =>
  controller.bulkPreview(
    SCHOOL_ID,
    selectionMode,
    q.studentIds,
    q.gradeLevels,
    q.feeStructureIds,
    'First Term',
    undefined as any,
    undefined as any,
    undefined as any,
    undefined as any,
    tenant,
    req,
  );

const qsOverArrayLimit = (values: string[]) => Object.fromEntries(values.map((v, i) => [String(i), v]));

describe('InvoicesController.bulkPreview — list params', () => {
  it.each([
    ['comma-separated (?gradeLevels=4,5)', '4,5'],
    ['repeated (?gradeLevels=4&gradeLevels=5)', ['4', '5']],
    ['bracketed (?gradeLevels[]=4&gradeLevels[]=5)', ['4', '5']],
    ['repeated and comma-separated (?gradeLevels=4,5&gradeLevels=5)', ['4,5', '5']],
  ])('gradeLevels %s', async (_label, gradeLevels) => {
    const { controller, invoicesService } = makeController();

    await call(controller, 'grades', { gradeLevels, feeStructureIds: 'fs-1' });

    expect(invoicesService.bulkPreview).toHaveBeenCalledWith(
      SCHOOL_ID,
      expect.objectContaining({ selectionMode: 'grades', gradeLevels: ['4', '5'], feeStructureIds: ['fs-1'] }),
      expect.anything(),
    );
  });

  it('studentIds and feeStructureIds accept repeated params too', async () => {
    const { controller, invoicesService } = makeController();

    await call(controller, 'students', { studentIds: ['s-1', 's-2,s-3'], feeStructureIds: ['fs-1', 'fs-2'] });

    expect(invoicesService.bulkPreview.mock.calls[0][1]).toMatchObject({
      studentIds: ['s-1', 's-2', 's-3'],
      feeStructureIds: ['fs-1', 'fs-2'],
    });
  });

  it('a param repeated more than 20 times arrives as an index-keyed object and is still a list', async () => {
    const { controller, invoicesService } = makeController();
    const ids = Array.from({ length: 25 }, (_, i) => `s-${i}`);

    await call(controller, 'students', { studentIds: qsOverArrayLimit(ids) });

    expect(invoicesService.bulkPreview.mock.calls[0][1].studentIds).toEqual(ids);
  });

  it('absent lists keep their old defaults', async () => {
    const { controller, invoicesService } = makeController();

    await call(controller, 'grades', {});

    expect(invoicesService.bulkPreview.mock.calls[0][1]).toMatchObject({
      studentIds: undefined,
      gradeLevels: undefined,
      feeStructureIds: [],
    });
  });

  it.each([
    ['a keyed object (?gradeLevels[a]=4)', { a: '4' }],
    ['a nested object (?gradeLevels[0][x]=4)', [{ x: '4' }]],
    ['an index-keyed object holding an object', { 0: '4', 1: { x: '5' } }],
  ])('gradeLevels as %s is a 400 and the service is not called', async (_label, gradeLevels) => {
    const { controller, invoicesService } = makeController();

    await expect(call(controller, 'grades', { gradeLevels })).rejects.toThrow(BadRequestException);
    expect(invoicesService.bulkPreview).not.toHaveBeenCalled();
  });

  it.each(['studentIds', 'feeStructureIds'] as const)('%s with a malformed shape is a 400', async (param) => {
    const { controller, invoicesService } = makeController();

    await expect(call(controller, 'students', { studentIds: 's-1', [param]: { a: 'x' } })).rejects.toThrow(
      BadRequestException,
    );
    expect(invoicesService.bulkPreview).not.toHaveBeenCalled();
  });
});

describe('parseListQuery', () => {
  it('trims values, drops blanks and removes duplicates, keeping first-seen order', () => {
    expect(parseListQuery('gradeLevels', [' 5 , 4', '', '5', ' ,4,, UKG '])).toEqual(['5', '4', 'UKG']);
  });

  it('keeps the ALL sentinel a single value when repeated', () => {
    expect(parseListQuery('gradeLevels', ['ALL', 'ALL'])).toEqual(['ALL']);
  });

  it.each([undefined, '', ' , ,', [], ['', ' ']])('a list with no values (%p) is undefined', (raw) => {
    expect(parseListQuery('gradeLevels', raw)).toBeUndefined();
  });

  it.each([null, 4, true, { a: '4' }, ['4', 5], [['4']]])('%p is a 400 naming the param', (raw) => {
    expect(() => parseListQuery('gradeLevels', raw)).toThrow(
      new BadRequestException('gradeLevels must be a comma-separated list or a repeated parameter'),
    );
  });
});
