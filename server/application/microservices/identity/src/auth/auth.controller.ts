/**
 * Auth Controller - Authentication endpoints
 * 
 * @module AuthController
 * @description Provides authentication endpoints: refresh, logout, current user and health. Sign-in is Amplify → Cognito (CORE-10.B06 removed POST /auth/login).
 */

import {
  Controller,
  Post,
  Get,
  Body,
  Req,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { Request } from 'express';
import { AuthService } from './auth.service';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext } from '@app/auth';
import {
  RefreshTokenDtoZ,
  LogoutDtoZ,
} from '../common/dto/zod-dtos';
import type {
  RefreshTokenResponseDto,
  CurrentUserResponseDto,
} from '@aibrains/shared-types';

@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  /**
   * Refresh access token
   * POST /auth/refresh
   */
  @Post('refresh')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async refreshToken(
    @Body() refreshTokenDto: RefreshTokenDtoZ,
    @TenantCredentials() tenant: TenantContext
  ): Promise<RefreshTokenResponseDto> {
    return this.authService.refreshToken(
      refreshTokenDto,
      tenant.tenantId,
      tenant.userId
    );
  }

  /**
   * Logout - invalidate session(s)
   * POST /auth/logout
   */
  @Post('logout')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(
    @Body() logoutDto: LogoutDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<void> {
    const context = {
      userId: tenant.userId,
      tenantId: tenant.tenantId,
      email: tenant.email,
      globalRole: tenant.globalRole,
      jwtToken: req.headers.authorization?.replace('Bearer ', '') || '',
    };

    return this.authService.logout(logoutDto, context);
  }

  /**
   * Get current authenticated user
   * GET /auth/me
   * 
   * @deprecated Use GET /users/me instead. This endpoint will be removed in v2.0.
   * The /users/me endpoint provides the same functionality with additional assignment data.
   */
  @Get('me')
  @UseGuards(JwtAuthGuard)
  async getCurrentUser(
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<CurrentUserResponseDto> {
    // Add deprecation warning header
    // Note: In production, this would be handled by a response interceptor
    console.warn('DEPRECATION WARNING: GET /auth/me is deprecated. Use GET /users/me instead.');
    
    const context = {
      userId: tenant.userId,
      tenantId: tenant.tenantId,
      email: tenant.email,
      globalRole: tenant.globalRole,
      jwtToken: req.headers.authorization?.replace('Bearer ', '') || '',
      username: tenant.username,
    };

    return this.authService.getCurrentUser(context);
  }

  /**
   * Health check endpoint (public)
   * GET /auth/health
   */
  @Get('health')
  @HttpCode(HttpStatus.OK)
  health(): { status: string } {
    return { status: 'ok' };
  }
}
