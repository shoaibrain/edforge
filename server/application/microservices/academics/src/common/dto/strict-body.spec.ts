import { BadRequestException } from '@nestjs/common';
import { lastValueFrom, of } from 'rxjs';
import { z } from 'zod';
import { StrictBodyInterceptor, unknownFields } from './strict-body';

const schema = z.object({
  name: z.string(),
  letters: z.array(z.object({ letter: z.string(), min: z.number() })).optional(),
  nested: z.object({ a: z.number() }).nullable().optional(),
  meta: z.record(z.string()).optional(),
  open: z.object({ a: z.number() }).passthrough().optional(),
  either: z.union([z.object({ x: z.number() }), z.string()]).optional(),
}).partial().omit({ either: true });

describe('unknownFields (ACAD-1.B07)', () => {
  it('names top-level, nested and array-element paths the schema does not declare', () => {
    expect(unknownFields(schema, {
      name: 'n', isActive: false, letters: [{ letter: 'A', min: 90, extra: 1 }, { letter: 'B', min: 80 }], nested: { a: 1, b: 2 },
    })).toEqual(['isActive', 'letters[0].extra', 'nested.b']);
  });

  it('accepts a body that only uses declared fields, including null and omitted ones', () => {
    expect(unknownFields(schema, { name: 'n', nested: null })).toEqual([]);
    expect(unknownFields(schema, {})).toEqual([]);
  });

  it('does not judge records, passthrough objects or non-object bodies', () => {
    expect(unknownFields(schema, { meta: { anything: 'x' }, open: { a: 1, b: 2 } })).toEqual([]);
    expect(unknownFields(schema, 'text')).toEqual([]);
    expect(unknownFields(schema, undefined)).toEqual([]);
  });

  it('flags a field the schema omitted (non-writable)', () => {
    expect(unknownFields(schema, { either: 'x' })).toEqual(['either']);
  });

  it('judges a discriminated union by the option its discriminator names (ACAD-2.B02)', () => {
    const union = z.discriminatedUnion('mode', [
      z.object({ mode: z.literal('create'), course: z.object({ name: z.string() }) }),
      z.object({ mode: z.literal('update'), id: z.string(), course: z.object({ name: z.string() }) }),
    ]);
    expect(unknownFields(union, { mode: 'create', course: { name: 'n', extra: 1 }, id: 'x' })).toEqual(['course.extra', 'id']);
    expect(unknownFields(union, { mode: 'update', id: 'x', course: { name: 'n' } })).toEqual([]);
    expect(unknownFields(union, { mode: 'other', anything: 1 })).toEqual([]);
  });
});

describe('StrictBodyInterceptor (acadStrictDtos)', () => {
  const run = async (mode: string | undefined, body: unknown) => {
    if (mode) process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStrictDtos: mode } });
    else delete process.env.CORE_FLAGS_JSON;
    const ctx = { switchToHttp: () => ({ getRequest: () => ({ body }) }) } as never;
    const handled = jest.fn(() => of('handled'));
    const result = lastValueFrom(new StrictBodyInterceptor(schema, 'test.route').intercept(ctx, { handle: handled }));
    return { result, handled };
  };
  let lines: string[];

  beforeEach(() => {
    lines = [];
    jest.spyOn(process.stdout, 'write').mockImplementation(((line: string) => { lines.push(line); return true; }) as never);
  });
  afterEach(() => {
    delete process.env.CORE_FLAGS_JSON;
    jest.restoreAllMocks();
  });

  it('off (unset): passes everything and emits nothing', async () => {
    const { result } = await run(undefined, { name: 'n', isActive: true });
    await expect(result).resolves.toBe('handled');
    expect(lines.some(l => l.includes('AcadUnknownField'))).toBe(false);
  });

  it('warn: passes the request and counts the route', async () => {
    const { result } = await run('warn', { name: 'n', isActive: true });
    await expect(result).resolves.toBe('handled');
    const metric = lines.find(l => l.includes('"AcadUnknownField":1'));
    expect(metric).toContain('"route":"test.route"');
    expect(metric).toContain('"Mode":"warn"');
    expect(metric).not.toContain('isActive');
  });

  it('enforce: refuses with UNKNOWN_FIELDS and field paths before the handler runs', async () => {
    const { result, handled } = await run('enforce', { name: 'n', isActive: true, letters: [{ letter: 'A', min: 1, x: 1 }] });
    const error = await result.catch((e: BadRequestException) => e) as BadRequestException;
    expect(error).toBeInstanceOf(BadRequestException);
    expect(error.getResponse()).toEqual({
      code: 'UNKNOWN_FIELDS',
      message: 'The request contains fields this endpoint does not accept.',
      meta: { fields: [{ field: 'isActive', message: 'Not a writable field' }, { field: 'letters[0].x', message: 'Not a writable field' }] },
    });
    expect(handled).not.toHaveBeenCalled();
  });

  it('enforce: a clean body passes', async () => {
    const { result } = await run('enforce', { name: 'n' });
    await expect(result).resolves.toBe('handled');
  });
});
