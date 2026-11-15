import { BadRequestException, ConflictException, HttpException, NotFoundException } from '@nestjs/common';
import { GlobalExceptionFilter } from '@app/exceptions';
import { FinanceErrors } from '../errors/finance-errors';
import {
  FINANCE_DOMAIN_ERROR_METRIC,
  FINANCE_METRIC_NAMESPACE,
  FINANCE_SERVER_ERROR_METRIC,
  FinanceExceptionFilter,
  domainErrorEmf,
  financeErrorCode,
} from './finance-exception.filter';

const host = {} as any;

describe('FinanceExceptionFilter', () => {
  let lines: string[];
  let filter: FinanceExceptionFilter;
  let superCatch: jest.SpyInstance;

  beforeEach(() => {
    lines = [];
    filter = new FinanceExceptionFilter((line) => lines.push(line));
    superCatch = jest.spyOn(GlobalExceptionFilter.prototype, 'catch').mockImplementation(() => undefined);
  });

  afterEach(() => superCatch.mockRestore());

  it('emits one EMF metric line for a coded finance error, then delegates', () => {
    const error = new ConflictException({ code: FinanceErrors.CONCURRENT_UPDATE, message: 'retry' });
    filter.catch(error, host);

    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0]);
    expect(record).toMatchObject({
      Code: 'CONCURRENT_UPDATE',
      HttpStatus: 409,
      [FINANCE_DOMAIN_ERROR_METRIC]: 1,
      _aws: {
        CloudWatchMetrics: [
          {
            Namespace: FINANCE_METRIC_NAMESPACE,
            Dimensions: [['Code'], []],
            Metrics: [{ Name: FINANCE_DOMAIN_ERROR_METRIC, Unit: 'Count' }],
          },
        ],
      },
    });
    expect(typeof record._aws.Timestamp).toBe('number');
    expect(superCatch).toHaveBeenCalledWith(error, host);
  });

  it.each([
    ['an uncoded HTTP error', new NotFoundException('Invoice not found')],
    ['a code that is not a finance code', new BadRequestException({ code: 'SOMETHING_ELSE' })],
  ])('emits nothing for %s, and still delegates', (_label, error) => {
    filter.catch(error, host);
    expect(lines).toHaveLength(0);
    expect(superCatch).toHaveBeenCalledWith(error, host);
  });

  it('still delegates when writing the metric fails', () => {
    const broken = new FinanceExceptionFilter(() => {
      throw new Error('stdout closed');
    });
    const error = new BadRequestException({ code: FinanceErrors.PAYMENT_EXCEEDS_ALLOCATABLE });
    expect(() => broken.catch(error, host)).not.toThrow();
    expect(superCatch).toHaveBeenCalledWith(error, host);
  });

  it('recognises every FinanceErrors code', () => {
    for (const code of Object.values(FinanceErrors)) {
      expect(financeErrorCode(new HttpException({ code }, 400))).toBe(code);
    }
  });

  it('counts a validation-pipe refusal whose issue names a finance code (FIN-AG.1)', () => {
    const exception = new BadRequestException({
      statusCode: 400,
      message: 'Validation failed',
      errors: [{ code: 'custom', path: ['effectiveFrom'], message: 'm', params: { code: 'AGREEMENT_DATE_OUT_OF_RANGE' } }],
    });
    expect(financeErrorCode(exception)).toBe('AGREEMENT_DATE_OUT_OF_RANGE');
  });

  it('builds a stable record', () => {
    expect(JSON.parse(domainErrorEmf('INVOICE_NOT_FOUND', 404, 1_700_000_000_000))).toEqual({
      _aws: {
        Timestamp: 1_700_000_000_000,
        CloudWatchMetrics: [
          {
            Namespace: 'EdForge/Finance',
            Dimensions: [['Code'], []],
            Metrics: [{ Name: 'FinanceDomainError', Unit: 'Count' }],
          },
        ],
      },
      Code: 'INVOICE_NOT_FOUND',
      HttpStatus: 404,
      FinanceDomainError: 1,
    });
  });

  describe('FinanceServerError (FIN-9.10)', () => {
    const server = () => lines.map((l) => JSON.parse(l)).filter((r) => FINANCE_SERVER_ERROR_METRIC in r);

    it.each([
      ['a plain Error', new Error('boom'), '500'],
      ['a non-error value', 'boom', '500'],
      ['a 503 HttpException', new HttpException('down', 503), '503'],
    ])('counts %s as a 5xx, by status and in total', (_label, error, status) => {
      filter.catch(error, host);
      expect(server()).toEqual([
        expect.objectContaining({
          HttpStatus: status,
          [FINANCE_SERVER_ERROR_METRIC]: 1,
          _aws: expect.objectContaining({
            CloudWatchMetrics: [{ Namespace: FINANCE_METRIC_NAMESPACE, Dimensions: [['HttpStatus'], []], Metrics: [{ Name: FINANCE_SERVER_ERROR_METRIC, Unit: 'Count' }] }],
          }),
        }),
      ]);
      expect(superCatch).toHaveBeenCalledWith(error, host);
    });

    it('a 4xx, coded or not, is not a server error', () => {
      filter.catch(new NotFoundException('x'), host);
      filter.catch(new ConflictException({ code: FinanceErrors.CONCURRENT_UPDATE }), host);
      expect(server()).toEqual([]);
    });
  });
});
