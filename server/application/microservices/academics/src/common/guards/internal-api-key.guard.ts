/**
 * Internal API Key Guard
 *
 * Validates service-to-service requests using a shared secret.
 * Used on internal endpoints that should not be callable from the
 * public API Gateway (Service Connect mesh only).
 */

import { Injectable, CanActivate, ExecutionContext, UnauthorizedException, Logger } from '@nestjs/common';
import { internalApiKeys, matchesInternalApiKey } from '@app/common-utils';

@Injectable()
export class InternalApiKeyGuard implements CanActivate {
  private readonly logger = new Logger(InternalApiKeyGuard.name);
  private readonly apiKeys: string[];

  constructor() {
    this.apiKeys = internalApiKeys();
    this.logger.log({ action: 'internal_api_key_guard.init', internalApiKeyConfigured: this.apiKeys.length > 0, acceptedKeys: this.apiKeys.length });
  }

  canActivate(context: ExecutionContext): boolean {
    if (this.apiKeys.length === 0) {
      throw new UnauthorizedException('Internal API key not configured');
    }

    const request = context.switchToHttp().getRequest();
    if (!matchesInternalApiKey(request.headers['x-internal-api-key'], this.apiKeys)) {
      throw new UnauthorizedException('Invalid internal API key');
    }

    return true;
  }
}
