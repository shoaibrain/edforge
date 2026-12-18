import { PublicRoute } from '@app/auth';
import { Controller, Get, Header, Param } from '@nestjs/common';
import { DocVerifyService, type DocVerifyAnswer } from './doc-verify.service';

/**
 * #1858 B4 — public, no sign-in: GET /tenants/verify/:token, the address in
 * a printed paper's QR code. Rate-limited by its own stage method throttle
 * (shared-infra-stack).
 */
@Controller('tenants')
export class DocVerifyController {
  constructor(private readonly docVerify: DocVerifyService) {}

  @PublicRoute()
  @Get('verify/:token')
  @Header('Cache-Control', 'public, max-age=60')
  verify(@Param('token') token: string): Promise<DocVerifyAnswer> {
    return this.docVerify.verify(token);
  }
}
