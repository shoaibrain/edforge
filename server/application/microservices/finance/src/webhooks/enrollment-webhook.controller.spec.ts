/**
 * Enrollment Webhook Controller Integration Tests
 *
 * Tests the HTTP endpoint layer: Zod validation, API key guard,
 * JWT extraction, enrollmentType normalization, and grade normalization.
 */

import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, HttpStatus } from '@nestjs/common';
import * as request from 'supertest';
import { EnrollmentWebhookController } from './enrollment-webhook.controller';
import { EnrollmentBillingService } from './enrollment-billing.service';
import { InternalApiKeyGuard } from '../common/guards/internal-api-key.guard';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { ForbiddenException, UnauthorizedException, type ExecutionContext } from '@nestjs/common';
import { FinanceInternalClaimTenantGuard } from '../common/guards/internal-claim-tenant.guard';

// ============================================================================
// Mocks
// ============================================================================

const mockBillingService = {
  handleEnrollment: jest.fn().mockResolvedValue({
    accountId: 'account-001',
    invoiceId: 'invoice-001',
    feeCount: 1,
  }),
  handleWithdrawal: jest.fn().mockResolvedValue({
    cancelledCount: 1,
    skippedCount: 0,
  }),
};

const VALID_API_KEY = 'test-internal-api-key';

const validPayload = {
  tenantId: 'tenant-001',
  studentId: 'student-001',
  schoolId: 'school-001',
  academicYearId: 'year-001',
  gradeLevel: '5',
  enrollmentId: 'enrollment-001',
  enrollmentType: 'new',
  enrollmentDate: '2026-04-01',
  studentName: 'Test Student',
};

describe('EnrollmentWebhookController', () => {
  let app: INestApplication;

  beforeAll(async () => {
    // Set the API key env var before module init
    process.env.INTERNAL_API_KEY = VALID_API_KEY;

    const module: TestingModule = await Test.createTestingModule({
      controllers: [EnrollmentWebhookController],
      providers: [
        { provide: EnrollmentBillingService, useValue: mockBillingService },
        InternalApiKeyGuard,
      ],
    })
      // Stand-in for the Cognito-verified JWT: "Bearer jwt" belongs to tenant-001.
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: ExecutionContext) => {
          const req = ctx.switchToHttp().getRequest();
          if (req.headers.authorization !== 'Bearer jwt') throw new UnauthorizedException();
          req.user = { tenantId: 'tenant-001', userId: 'operator-1', globalRole: 'TenantUser' };
          return true;
        },
      })
      // Stand-in for the claim guard (CORE-3.B10): any bearer token is verified
      // for tenant-001; no token, or a stated tenant that differs, is refused.
      .overrideGuard(FinanceInternalClaimTenantGuard)
      .useValue({
        canActivate: (ctx: ExecutionContext) => {
          const req = ctx.switchToHttp().getRequest();
          const token = String(req.headers.authorization ?? '').replace(/^Bearer\s+/, '');
          const stated = req.headers['x-tenant-id'] || req.body?.tenantId;
          if (!token || (stated && stated !== 'tenant-001')) throw new ForbiddenException({ code: 'INTERNAL_TENANT_MISMATCH' });
          return true;
        },
      })
      .compile();

    app = module.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    delete process.env.INTERNAL_API_KEY;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockBillingService.handleEnrollment.mockResolvedValue({
      accountId: 'account-001',
      invoiceId: 'invoice-001',
      feeCount: 1,
    });
  });

  // --------------------------------------------------------------------------
  // Valid payload
  // --------------------------------------------------------------------------

  it('should return 200 with valid payload and API key', async () => {
    const response = await request(app.getHttpServer())
      .post('/internal/webhooks/enrollment-completed')
      .set('x-internal-api-key', VALID_API_KEY)
      .set('Authorization', 'Bearer test-jwt-token')
      .send(validPayload)
      .expect(HttpStatus.CREATED);

    expect(response.body).toEqual({
      accountId: 'account-001',
      invoiceId: 'invoice-001',
      feeCount: 1,
    });
  });

  // --------------------------------------------------------------------------
  // API key validation
  // --------------------------------------------------------------------------

  it('should return 401 when API key is missing', async () => {
    await request(app.getHttpServer())
      .post('/internal/webhooks/enrollment-completed')
      .send(validPayload)
      .expect(HttpStatus.UNAUTHORIZED);
  });

  it('should return 401 when API key is wrong', async () => {
    await request(app.getHttpServer())
      .post('/internal/webhooks/enrollment-completed')
      .set('x-internal-api-key', 'wrong-key')
      .send(validPayload)
      .expect(HttpStatus.UNAUTHORIZED);
  });

  // --------------------------------------------------------------------------
  // Zod validation — missing required fields
  // --------------------------------------------------------------------------

  it('should return 400 when tenantId is missing', async () => {
    const { tenantId, ...noTenant } = validPayload;
    await request(app.getHttpServer())
      .post('/internal/webhooks/enrollment-completed')
      .set('x-internal-api-key', VALID_API_KEY)
      .set('Authorization', 'Bearer jwt')
      .send(noTenant)
      .expect(HttpStatus.BAD_REQUEST);
  });

  it('should return 400 when studentId is missing', async () => {
    const { studentId, ...noStudent } = validPayload;
    await request(app.getHttpServer())
      .post('/internal/webhooks/enrollment-completed')
      .set('x-internal-api-key', VALID_API_KEY)
      .set('Authorization', 'Bearer jwt')
      .send(noStudent)
      .expect(HttpStatus.BAD_REQUEST);
  });

  it('should return 400 when gradeLevel is missing', async () => {
    const { gradeLevel, ...noGrade } = validPayload;
    await request(app.getHttpServer())
      .post('/internal/webhooks/enrollment-completed')
      .set('x-internal-api-key', VALID_API_KEY)
      .set('Authorization', 'Bearer jwt')
      .send(noGrade)
      .expect(HttpStatus.BAD_REQUEST);
  });

  it('should return 400 when enrollmentDate is missing, instead of billing from the UTC date', async () => {
    const { enrollmentDate, ...noDate } = validPayload;
    await request(app.getHttpServer())
      .post('/internal/webhooks/enrollment-completed')
      .set('x-internal-api-key', VALID_API_KEY)
      .set('Authorization', 'Bearer jwt')
      .send(noDate)
      .expect(HttpStatus.BAD_REQUEST);
  });

  // --------------------------------------------------------------------------
  // enrollmentType normalization: 'new' → 'new_admission'
  // --------------------------------------------------------------------------

  it('should normalize enrollmentType "new" to "new_admission"', async () => {
    await request(app.getHttpServer())
      .post('/internal/webhooks/enrollment-completed')
      .set('x-internal-api-key', VALID_API_KEY)
      .set('Authorization', 'Bearer test-jwt')
      .send({ ...validPayload, enrollmentType: 'new' })
      .expect(HttpStatus.CREATED);

    expect(mockBillingService.handleEnrollment).toHaveBeenCalledWith(
      expect.objectContaining({ enrollmentType: 'new_admission' }),
      expect.any(Object),
    );
  });

  it('should pass "transfer" enrollmentType unchanged', async () => {
    await request(app.getHttpServer())
      .post('/internal/webhooks/enrollment-completed')
      .set('x-internal-api-key', VALID_API_KEY)
      .set('Authorization', 'Bearer test-jwt')
      .send({ ...validPayload, enrollmentType: 'transfer' })
      .expect(HttpStatus.CREATED);

    expect(mockBillingService.handleEnrollment).toHaveBeenCalledWith(
      expect.objectContaining({ enrollmentType: 'transfer' }),
      expect.any(Object),
    );
  });

  // --------------------------------------------------------------------------
  // Grade level normalization: lowercase → uppercase
  // --------------------------------------------------------------------------

  it('should normalize gradeLevel to uppercase', async () => {
    await request(app.getHttpServer())
      .post('/internal/webhooks/enrollment-completed')
      .set('x-internal-api-key', VALID_API_KEY)
      .set('Authorization', 'Bearer test-jwt')
      .send({ ...validPayload, gradeLevel: 'pk' })
      .expect(HttpStatus.CREATED);

    expect(mockBillingService.handleEnrollment).toHaveBeenCalledWith(
      expect.objectContaining({ gradeLevel: 'PK' }),
      expect.any(Object),
    );
  });

  // --------------------------------------------------------------------------
  // JWT extraction from Authorization header
  // --------------------------------------------------------------------------

  it('should extract JWT from Authorization header', async () => {
    await request(app.getHttpServer())
      .post('/internal/webhooks/enrollment-completed')
      .set('x-internal-api-key', VALID_API_KEY)
      .set('Authorization', 'Bearer my-jwt-token')
      .send(validPayload)
      .expect(HttpStatus.CREATED);

    expect(mockBillingService.handleEnrollment).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ jwtToken: 'my-jwt-token' }),
    );
  });

  it('a call with no verified token is 403, even with the key and a body jwtToken (CORE-3.B10)', async () => {
    await request(app.getHttpServer())
      .post('/internal/webhooks/enrollment-completed')
      .set('x-internal-api-key', VALID_API_KEY)
      .send({ ...validPayload, jwtToken: 'body-jwt-token' })
      .expect(HttpStatus.FORBIDDEN);
    expect(mockBillingService.handleEnrollment).not.toHaveBeenCalled();
  });

  it('a body tenant that differs from the token\'s is 403 and bills nothing (CORE-3.B10)', async () => {
    await request(app.getHttpServer())
      .post('/internal/webhooks/enrollment-completed')
      .set('x-internal-api-key', VALID_API_KEY)
      .set('Authorization', 'Bearer jwt')
      .send({ ...validPayload, tenantId: 'tenant-OTHER' })
      .expect(HttpStatus.FORBIDDEN);
    expect(mockBillingService.handleEnrollment).not.toHaveBeenCalled();
  });

  // --------------------------------------------------------------------------
  // Idempotency: same enrollmentId returns same invoice
  // --------------------------------------------------------------------------

  it('should return same result when called twice with same enrollmentId', async () => {
    const idempotentResult = { accountId: 'account-001', invoiceId: 'invoice-001', feeCount: 1 };
    mockBillingService.handleEnrollment.mockResolvedValue(idempotentResult);

    const first = await request(app.getHttpServer())
      .post('/internal/webhooks/enrollment-completed')
      .set('x-internal-api-key', VALID_API_KEY)
      .set('Authorization', 'Bearer jwt')
      .send(validPayload)
      .expect(HttpStatus.CREATED);

    const second = await request(app.getHttpServer())
      .post('/internal/webhooks/enrollment-completed')
      .set('x-internal-api-key', VALID_API_KEY)
      .set('Authorization', 'Bearer jwt')
      .send(validPayload)
      .expect(HttpStatus.CREATED);

    expect(first.body).toEqual(second.body);
  });

  // --------------------------------------------------------------------------
  // Student withdrawn endpoint
  // --------------------------------------------------------------------------

  it('should handle student withdrawal', async () => {
    const response = await request(app.getHttpServer())
      .post('/internal/webhooks/student-withdrawn')
      .set('x-internal-api-key', VALID_API_KEY)
      .set('Authorization', 'Bearer jwt')
      .send({ tenantId: 'tenant-001', studentId: 'student-001', schoolId: 'school-001' })
      .expect(HttpStatus.CREATED);

    expect(response.body).toEqual({ cancelledCount: 1, skippedCount: 0 });
  });

  it('should return 400 for withdrawal with missing schoolId', async () => {
    await request(app.getHttpServer())
      .post('/internal/webhooks/student-withdrawn')
      .set('x-internal-api-key', VALID_API_KEY)
      .set('Authorization', 'Bearer jwt')
      .send({ tenantId: 'tenant-001', studentId: 'student-001' })
      .expect(HttpStatus.BAD_REQUEST);
  });

  // CORE-1.B12 — the withdrawal's tenant comes from the verified JWT.
  it('withdrawal runs in the JWT tenant, never the body\'s', async () => {
    await request(app.getHttpServer())
      .post('/internal/webhooks/student-withdrawn')
      .set('x-internal-api-key', VALID_API_KEY)
      .set('Authorization', 'Bearer jwt')
      .send({ studentId: 'student-001', schoolId: 'school-001' })
      .expect(HttpStatus.CREATED);
    expect(mockBillingService.handleWithdrawal).toHaveBeenCalledWith(
      'school-001',
      'student-001',
      expect.objectContaining({ tenantId: 'tenant-001', userId: 'operator-1', jwtToken: 'jwt' }),
    );
  });

  it('withdrawal with a body tenant that differs from the JWT tenant is 403 and cancels nothing', async () => {
    await request(app.getHttpServer())
      .post('/internal/webhooks/student-withdrawn')
      .set('x-internal-api-key', VALID_API_KEY)
      .set('Authorization', 'Bearer jwt')
      .send({ tenantId: 'tenant-OTHER', studentId: 'student-001', schoolId: 'school-001' })
      .expect(HttpStatus.FORBIDDEN);
    expect(mockBillingService.handleWithdrawal).not.toHaveBeenCalled();
  });

  it('withdrawal without a JWT is refused, even with the internal key', async () => {
    await request(app.getHttpServer())
      .post('/internal/webhooks/student-withdrawn')
      .set('x-internal-api-key', VALID_API_KEY)
      .send({ tenantId: 'tenant-001', studentId: 'student-001', schoolId: 'school-001' })
      .expect(HttpStatus.FORBIDDEN);
    expect(mockBillingService.handleWithdrawal).not.toHaveBeenCalled();
  });
});
