import { BadRequestException, CallHandler, ExecutionContext, Logger, NestInterceptor, UseInterceptors } from '@nestjs/common';
import { from, switchMap, type Observable } from 'rxjs';
import { z, type ZodTypeAny } from 'zod';
import { flaggedRefusal, academicFlag } from '@app/common-utils';

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

function unwrap(schema: ZodTypeAny): ZodTypeAny {
  let current = schema;
  for (;;) {
    if (current instanceof z.ZodOptional || current instanceof z.ZodNullable) current = current.unwrap();
    else if (current instanceof z.ZodDefault) current = current._def.innerType;
    else if (current instanceof z.ZodEffects) current = current.innerType();
    else if (current instanceof z.ZodBranded) current = current.unwrap();
    else return current;
  }
}

/**
 * The paths of body fields the schema does not declare, which Zod's default
 * strip would drop without a word. A discriminated union is judged by the
 * option its discriminator names; objects that pass unknown keys through,
 * other unions and records are not judged.
 */
export function unknownFields(schema: ZodTypeAny, value: unknown, path = ''): string[] {
  const type = unwrap(schema);
  if (type instanceof z.ZodObject) {
    if (!isPlainObject(value) || type._def.unknownKeys !== 'strip') return [];
    const shape = type.shape as Record<string, ZodTypeAny>;
    return Object.keys(value).flatMap((key) => {
      const at = path ? `${path}.${key}` : key;
      return key in shape ? unknownFields(shape[key], value[key], at) : [at];
    });
  }
  if (type instanceof z.ZodDiscriminatedUnion) {
    if (!isPlainObject(value)) return [];
    const option = type.optionsMap.get(value[type.discriminator] as never);
    return option ? unknownFields(option, value, path) : [];
  }
  if (type instanceof z.ZodArray && Array.isArray(value)) {
    return value.flatMap((item, i) => unknownFields(type.element, item, `${path}[${i}]`));
  }
  return [];
}

/**
 * ACAD-1.B07 (ADR-01) — a write body's fields the route does not accept.
 * Staged behind the academics flag `acadStrictDtos`: off keeps today's silent
 * strip; warn logs the field paths (never their values) and counts
 * `AcadUnknownField`; enforce refuses the whole request with 400
 * UNKNOWN_FIELDS before anything is written.
 */
export class StrictBodyInterceptor implements NestInterceptor {
  private readonly logger = new Logger('StrictBody');

  constructor(private readonly schema: ZodTypeAny, private readonly route: string) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest();
    // A `mode` query selects another body shape on the same route; its own parser checks it.
    if (req?.query?.mode) return next.handle();
    return from(this.check(req?.body, req?.user?.tenantId)).pipe(switchMap(() => next.handle()));
  }

  private async check(body: unknown, tenantId: string): Promise<void> {
    const mode = await academicFlag('acadStrictDtos', tenantId);
    if (mode !== 'warn' && mode !== 'enforce') return;
    const fields = unknownFields(this.schema, body);
    if (fields.length === 0) return;
    this.logger.warn(`unknown write fields route=${this.route} mode=${mode} fields=${fields.join(',')}`);
    if (flaggedRefusal(mode, 'AcadUnknownField', { service: 'academics', route: this.route })) {
      throw new BadRequestException({
        code: 'UNKNOWN_FIELDS',
        message: 'The request contains fields this endpoint does not accept.',
        meta: { fields: fields.map((field) => ({ field, message: 'Not a writable field' })) },
      });
    }
  }
}

export const StrictBody = (schema: ZodTypeAny, route: string) => UseInterceptors(new StrictBodyInterceptor(schema, route));
