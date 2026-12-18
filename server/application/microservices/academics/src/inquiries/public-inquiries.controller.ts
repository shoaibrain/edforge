import { Body, Controller, Get, HttpStatus, Param, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { PublicRoute } from '@app/auth';
import { publicInquirySubmitSchema } from '@aibrains/shared-types';
import { InquiryPublicLinkService } from './inquiry-public-link.service';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getCurrentInvoke } = require('@codegenie/serverless-express') as typeof import('@codegenie/serverless-express');

const NOT_FOUND_BODY = { statusCode: 404, errorCode: 'NOT_FOUND', message: 'Not found' };
const MAX_BODY_BYTES = 8 * 1024;

/**
 * #1938 — the school's public inquiry form, no JWT: the token in the path is
 * the only credential. Every answer is written here rather than thrown, so the
 * exception filter never logs the path or the family's details, and every
 * refusal of the token is the same bare 404.
 */
@Controller('public-inquiries')
export class PublicInquiriesController {
  constructor(private readonly publicLink: InquiryPublicLinkService) {}

  @Get(':token')
  @PublicRoute()
  async form(@Param('token') token: string, @Res() res: Response): Promise<void> {
    headers(res);
    try {
      const form = await this.publicLink.form(token);
      if (!form) return void res.status(HttpStatus.NOT_FOUND).json(NOT_FOUND_BODY);
      res.status(HttpStatus.OK).json(form);
    } catch {
      unavailable(res);
    }
  }

  @Post(':token')
  @PublicRoute()
  async submit(@Param('token') token: string, @Body() body: unknown, @Req() req: Request, @Res() res: Response): Promise<void> {
    headers(res);
    if (Number(req.headers['content-length'] ?? 0) > MAX_BODY_BYTES) {
      return void res.status(HttpStatus.PAYLOAD_TOO_LARGE).json({ statusCode: 413, errorCode: 'PAYLOAD_TOO_LARGE', message: 'The form is too large' });
    }
    try {
      const parsed = publicInquirySubmitSchema.safeParse(body);
      if (!parsed.success) {
        if (!(await this.publicLink.form(token))) return void res.status(HttpStatus.NOT_FOUND).json(NOT_FOUND_BODY);
        const fields = [...new Set(parsed.error.issues.map((i) => i.path.join('.')))];
        return void res.status(HttpStatus.BAD_REQUEST).json({ statusCode: 400, errorCode: 'VALIDATION_FAILED', message: 'Check the highlighted fields', meta: { fields } });
      }
      const outcome = await this.publicLink.submit(token, parsed.data, sourceIp(req));
      if (outcome === 'not-found') return void res.status(HttpStatus.NOT_FOUND).json(NOT_FOUND_BODY);
      if (outcome === 'limited') {
        res.setHeader('Retry-After', '3600');
        return void res.status(HttpStatus.TOO_MANY_REQUESTS).json({ statusCode: 429, errorCode: 'TOO_MANY_REQUESTS', message: 'Too many inquiries from here; try again later' });
      }
      if (outcome === 'bad-phone') {
        return void res.status(HttpStatus.BAD_REQUEST).json({ statusCode: 400, errorCode: 'VALIDATION_FAILED', message: 'A phone number is 6 to 15 digits, optionally starting with +', meta: { fields: ['guardian.phone'] } });
      }
      res.status(HttpStatus.ACCEPTED).json({ received: true });
    } catch {
      unavailable(res);
    }
  }
}

function headers(res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

function unavailable(res: Response): void {
  res.status(HttpStatus.SERVICE_UNAVAILABLE).json({ statusCode: 503, errorCode: 'SERVICE_UNAVAILABLE', message: 'The form could not be sent. Retry later.' });
}

/** API Gateway's own record of the caller (not a client-set header); the socket address off Lambda. */
function sourceIp(req: Request): string {
  const fromGateway = getCurrentInvoke()?.event?.requestContext?.identity?.sourceIp;
  return typeof fromGateway === 'string' && fromGateway ? fromGateway : (req.socket?.remoteAddress ?? '');
}
