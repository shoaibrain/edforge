/**
 * Internal API Key Guard (Identity Service)
 *
 * Validates service-to-service requests using the shared INTERNAL_API_KEY.
 * Used on `/internal/*` endpoints (API-B additions) that must not be callable
 * by end-user browsers even with a valid Cognito JWT.
 */

import { Injectable, CanActivate, ExecutionContext, UnauthorizedException, Logger } from '@nestjs/common';
import { internalApiKeys, matchesInternalApiKey } from '@app/common-utils';

@Injectable()
export class InternalApiKeyGuard implements CanActivate {
  private readonly logger = new Logger(InternalApiKeyGuard.name);
  private readonly apiKeys: string[];

  constructor() {
    this.apiKeys = internalApiKeys();
    this.logger.log({
      action: 'internal_api_key_guard.init',
      internalApiKeyConfigured: this.apiKeys.length > 0,
      acceptedKeys: this.apiKeys.length,
    });
  }

  canActivate(context: ExecutionContext): boolean {
    if (this.apiKeys.length === 0) {
      throw new UnauthorizedException('Internal API key not configured');
    }

    const request = context.switchToHttp().getRequest();
    if (!matchesInternalApiKey(request.headers?.['x-internal-api-key'], this.apiKeys)) {
      throw new UnauthorizedException('Invalid internal API key');
    }

    return true;
  }
}
