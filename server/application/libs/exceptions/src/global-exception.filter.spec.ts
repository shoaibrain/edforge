import {
  ArgumentsHost,
  BadRequestException,
  ConflictException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ZodValidationException } from 'nestjs-zod';
import { z } from 'zod';
import { GlobalExceptionFilter } from './global-exception.filter';
import { BusinessException } from './exceptions';

const REQUEST_URL = '/finance/schools/s-1/agreements/a-1/activate';

function runFilter(exception: unknown, req: Record<string, unknown> = {}) {
  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  const host = {
    switchToHttp: () => ({
      getResponse: () => ({ status }),
      getRequest: () => ({
        url: REQUEST_URL,
        method: 'POST',
        headers: { 'x-request-id': 'req-1' },
        ...req,
      }),
    }),
  } as unknown as ArgumentsHost;

  new GlobalExceptionFilter().catch(exception, host);

  return { status: status.mock.calls[0][0] as number, body: json.mock.calls[0][0] };
}

describe('GlobalExceptionFilter', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('domain error payloads (finance 409 contract)', () => {
    it('forwards AGREEMENT_ACTIVE with its invoice references', () => {
      const { status, body } = runFilter(
        new ConflictException({
          code: 'AGREEMENT_ACTIVE',
          message: 'This agreement already priced an invoice this term.',
          agreementId: 'agr-1',
          existingInvoiceId: 'inv-1',
          existingInvoiceNumber: 'INV-2083-0001',
          coveredFeeTypes: ['tuition', 'exam'],
        }),
      );

      expect(status).toBe(409);
      expect(body).toMatchObject({
        statusCode: 409,
        errorCode: 'CONFLICT',
        code: 'AGREEMENT_ACTIVE',
        message: 'This agreement already priced an invoice this term.',
        agreementId: 'agr-1',
        existingInvoiceId: 'inv-1',
        existingInvoiceNumber: 'INV-2083-0001',
        coveredFeeTypes: ['tuition', 'exam'],
        requestId: 'req-1',
        path: REQUEST_URL,
      });
      expect(typeof body.timestamp).toBe('string');
    });

    it('omits existingInvoiceId when the lock backstop threw without one', () => {
      const { body } = runFilter(
        new ConflictException({
          code: 'AGREEMENT_ACTIVE',
          message: 'Concurrent generation detected.',
          agreementId: 'agr-1',
          coveredFeeTypes: ['tuition'],
        }),
      );

      expect(body.code).toBe('AGREEMENT_ACTIVE');
      expect(body.agreementId).toBe('agr-1');
      expect(body).not.toHaveProperty('existingInvoiceId');
    });

    it('forwards CONFLICTING_OPEN_INVOICES with the conflicts[] listing', () => {
      const conflicts = [
        { invoiceId: 'inv-1', invoiceNumber: 'INV-2083-0001', grandTotal: 15000, matchedFeeTypes: ['tuition'] },
        { invoiceId: 'inv-2', invoiceNumber: 'INV-2083-0002', grandTotal: 2500, matchedFeeTypes: ['exam'] },
      ];
      const { status, body } = runFilter(
        new ConflictException({
          code: 'CONFLICTING_OPEN_INVOICES',
          message: '2 open standard invoice(s) cover fee types this agreement replaces.',
          conflicts,
        }),
      );

      expect(status).toBe(409);
      expect(body.code).toBe('CONFLICTING_OPEN_INVOICES');
      expect(body.conflicts).toEqual(conflicts);
    });

    it('forwards AGREEMENT_OVERLAP with the offending students and agreement', () => {
      const { body } = runFilter(
        new ConflictException({
          code: 'AGREEMENT_OVERLAP',
          message: 'Another active agreement covers these students.',
          studentIds: ['stu-1', 'stu-2'],
          conflictingAgreementId: 'agr-9',
        }),
      );

      expect(body.code).toBe('AGREEMENT_OVERLAP');
      expect(body.studentIds).toEqual(['stu-1', 'stu-2']);
      expect(body.conflictingAgreementId).toBe('agr-9');
    });

    it('never lets a payload key overwrite the envelope', () => {
      const { status, body } = runFilter(
        new ConflictException({
          code: 'X',
          message: 'm',
          statusCode: 200,
          errorCode: 'NOT_A_STATUS_CODE',
          timestamp: 'evil',
          requestId: 'evil',
          path: '/evil',
        }),
      );

      expect(status).toBe(409);
      expect(body.statusCode).toBe(409);
      expect(body.errorCode).toBe('NOT_A_STATUS_CODE');
      expect(body.timestamp).not.toBe('evil');
      expect(body.requestId).toBe('req-1');
      expect(body.path).toBe(REQUEST_URL);
    });

    it('ignores a non-string code', () => {
      const { body } = runFilter(new ConflictException({ code: 42, message: 'm' }));
      expect(body).not.toHaveProperty('code');
      expect(body.errorCode).toBe('CONFLICT');
    });
  });

  describe('errorCode-only domain codes reach `code` (#1548)', () => {
    it('carries an UPPER_SNAKE errorCode in code, on the full wire shape', () => {
      const { status, body } = runFilter(new BadRequestException({ errorCode: 'EMIS_CODE_REQUIRED', message: 'EMIS code is required' }));
      expect(status).toBe(400);
      expect(body).toMatchObject({ statusCode: 400, errorCode: 'EMIS_CODE_REQUIRED', code: 'EMIS_CODE_REQUIRED', message: 'EMIS code is required' });
    });

    it('carries EXAM_DATES_OUT_OF_TERM_RANGE with its payload', () => {
      const { body } = runFilter(new BadRequestException({ errorCode: 'EXAM_DATES_OUT_OF_TERM_RANGE', message: 'm', termStart: '2026-04-15' }));
      expect(body).toMatchObject({ errorCode: 'EXAM_DATES_OUT_OF_TERM_RANGE', code: 'EXAM_DATES_OUT_OF_TERM_RANGE', termStart: '2026-04-15' });
    });

    it('an explicit code wins over errorCode', () => {
      const { body } = runFilter(new ConflictException({ code: 'AGREEMENT_ACTIVE', errorCode: 'OTHER_CODE', message: 'm' }));
      expect(body.code).toBe('AGREEMENT_ACTIVE');
    });

    it.each(['BAD_REQUEST', 'NOT_FOUND', 'CONFLICT', 'UNKNOWN_ERROR', 'lower_snake', 'SINGLEWORD', 42])('does not promote %p', (errorCode) => {
      const { body } = runFilter(new BadRequestException({ errorCode, message: 'm' }));
      expect(body).not.toHaveProperty('code');
    });

    it('a string-constructed exception still has no code', () => {
      expect(runFilter(new NotFoundException('gone')).body).not.toHaveProperty('code');
    });
  });

  describe('unchanged envelopes', () => {
    it('keeps the nestjs-zod 400 shape (errors[] + details.validationErrors)', () => {
      const parsed = z.object({ title: z.string() }).safeParse({});
      if (parsed.success) throw new Error('fixture must fail validation');
      const { status, body } = runFilter(new ZodValidationException(parsed.error));

      expect(status).toBe(400);
      expect(body.statusCode).toBe(400);
      expect(body.errorCode).toBe('BAD_REQUEST');
      expect(body.message).toBe('Validation failed');
      expect(body.errors).toEqual([
        expect.objectContaining({ path: ['title'], code: 'invalid_type' }),
      ]);
      expect(body.details.validationErrors).toEqual([
        expect.objectContaining({ path: 'title', code: 'invalid_type' }),
      ]);
      expect(body).not.toHaveProperty('code');
      expect(Object.keys(body).sort()).toEqual(
        ['details', 'errorCode', 'errors', 'message', 'path', 'requestId', 'statusCode', 'timestamp'],
      );
    });

    it('promotes a custom issue\'s params.code to the response code and message', () => {
      const parsed = z
        .object({ effectiveFrom: z.string() })
        .superRefine((v, ctx) =>
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['effectiveFrom'],
            message: `effectiveFrom ${v.effectiveFrom} is not a supported date.`,
            params: { code: 'AGREEMENT_DATE_OUT_OF_RANGE' },
          }),
        )
        .safeParse({ effectiveFrom: '2083-07-23' });
      if (parsed.success) throw new Error('fixture must fail validation');
      const { status, body } = runFilter(new ZodValidationException(parsed.error));

      expect(status).toBe(400);
      expect(body).toMatchObject({
        statusCode: 400,
        errorCode: 'BAD_REQUEST',
        code: 'AGREEMENT_DATE_OUT_OF_RANGE',
        message: 'effectiveFrom 2083-07-23 is not a supported date.',
        errors: [expect.objectContaining({ path: ['effectiveFrom'], code: 'custom' })],
      });
    });

    it('answers 400 when a controller already joined the issue paths into strings', () => {
      const { status, body } = runFilter(new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid repair request',
        errors: [{ path: 'schoolId', message: 'Required' }, { path: 'a.b', message: 'Bad' }, { message: 'No path' }],
      }));

      expect(status).toBe(400);
      expect(body.code).toBe('VALIDATION_ERROR');
      expect(body.errors).toEqual([
        expect.objectContaining({ path: ['schoolId'] }),
        expect.objectContaining({ path: ['a', 'b'] }),
        expect.objectContaining({ path: [] }),
      ]);
      expect(body.details.validationErrors.map((e: { path: string }) => e.path)).toEqual(['schoolId', 'a.b', '']);
    });

    it('keeps the BusinessException shape (errorCode + details)', () => {
      const { status, body } = runFilter(
        new BusinessException('EMIS code required', 400, 'EMIS_CODE_REQUIRED', { country: 'NPL' }),
      );

      expect(status).toBe(400);
      expect(body.errorCode).toBe('EMIS_CODE_REQUIRED');
      expect(body.details).toEqual({ country: 'NPL' });
      expect(body).not.toHaveProperty('code');
      expect(Object.keys(body).sort()).toEqual(
        ['details', 'errorCode', 'message', 'path', 'requestId', 'statusCode', 'timestamp'],
      );
    });

    it('keeps string-constructed HttpExceptions minimal (no Nest `error` label)', () => {
      const { status, body } = runFilter(new NotFoundException('School not found'));

      expect(status).toBe(404);
      expect(body).toMatchObject({
        statusCode: 404,
        errorCode: 'NOT_FOUND',
        message: 'School not found',
      });
      expect(body).not.toHaveProperty('error');
      expect(body).not.toHaveProperty('code');
    });

    it('maps unknown errors to a generic 500 without leaking the message', () => {
      const { status, body } = runFilter(new Error('dynamodb credentials expired'));

      expect(status).toBe(500);
      expect(body.errorCode).toBe('INTERNAL_SERVER_ERROR');
      expect(body.message).toBe('An unexpected error occurred');
      expect(JSON.stringify(body)).not.toContain('dynamodb');
    });
  });
  describe('log severity follows the status class (#468)', () => {
    const errorSpy = () => Logger.prototype.error as unknown as jest.Mock;
    const warnSpy = () => Logger.prototype.warn as unknown as jest.Mock;

    it('logs a business-rule 409 at WARN with no stack', () => {
      runFilter(
        new ConflictException({
          code: 'AGREEMENT_ACTIVE',
          message: 'This agreement already priced an invoice this term.',
          agreementId: 'agr-1',
        }),
      );

      expect(errorSpy()).not.toHaveBeenCalled();
      expect(warnSpy()).toHaveBeenCalledTimes(1);
      const [logMessage, context] = warnSpy().mock.calls[0];
      expect(logMessage).toContain('409 CONFLICT');
      // Second arg is the logger context, never a stack trace.
      expect(context).toBe('GlobalExceptionFilter');
    });

    it('logs the path without its query string or the calendar feed token', () => {
      runFilter(new NotFoundException('Feed not found'), { url: '/calendar-feeds/s3cr3t?name=Asha', method: 'GET' });
      const [logMessage] = warnSpy().mock.calls[0];
      expect(logMessage).toContain('[GET] /calendar-feeds/*** - 404');
      expect(logMessage).not.toContain('s3cr3t');
      expect(logMessage).not.toContain('Asha');
    });

    it('logs a 400 validation failure at WARN', () => {
      const parsed = z.object({ title: z.string() }).safeParse({});
      if (parsed.success) throw new Error('fixture must fail validation');
      runFilter(new ZodValidationException(parsed.error));

      expect(errorSpy()).not.toHaveBeenCalled();
      expect(warnSpy()).toHaveBeenCalledTimes(1);
      expect(warnSpy().mock.calls[0][0]).toContain('400 BAD_REQUEST');
    });

    it('logs a 404 at WARN', () => {
      runFilter(new NotFoundException('School not found'));
      expect(errorSpy()).not.toHaveBeenCalled();
      expect(warnSpy()).toHaveBeenCalledTimes(1);
    });

    it('keeps an unhandled error at ERROR with its original stack', () => {
      const boom = new Error('dynamodb credentials expired');
      runFilter(boom);

      expect(warnSpy()).not.toHaveBeenCalled();
      // Once for the unhandled-exception line, once for the response line.
      expect(errorSpy()).toHaveBeenCalled();
      const stacks = errorSpy().mock.calls.map((c: unknown[]) => c[1]);
      expect(stacks).toContain(boom.stack);
    });

    it('keeps an explicit 5xx HttpException at ERROR', () => {
      runFilter(new ServiceUnavailableException('downstream is down'));

      expect(warnSpy()).not.toHaveBeenCalled();
      expect(errorSpy()).toHaveBeenCalledTimes(1);
      expect(errorSpy().mock.calls[0][0]).toContain('503 SERVICE_UNAVAILABLE');
    });
  });

  describe('request id (#1718)', () => {
    const jwt = (jti: string) =>
      `Bearer h.${Buffer.from(JSON.stringify({ jti })).toString('base64')}.s`;

    it('two calls with the same token get different ids from the correlation middleware', () => {
      const headers = { authorization: jwt('shared-jti') };
      const a = runFilter(new NotFoundException('x'), { headers, correlationId: 'corr-a' });
      const b = runFilter(new NotFoundException('x'), { headers, correlationId: 'corr-b' });
      expect(a.body.requestId).toBe('corr-a');
      expect(b.body.requestId).toBe('corr-b');
    });

    it('never falls back to the token jti', () => {
      const { body } = runFilter(new NotFoundException('x'), {
        headers: { authorization: jwt('shared-jti') },
      });
      expect(body.requestId).toBeUndefined();
    });
  });
});
