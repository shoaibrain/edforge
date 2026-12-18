/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: MIT-0
 */
import { Injectable, Logger } from '@nestjs/common';

// Hosts a local emulator serves Cognito from. The override also picks where the
// signing keys come from, so any other host is ignored.
const EMULATOR_ISSUER_HOSTS = new Set(['floci', 'localhost', '127.0.0.1', 'host.docker.internal']);

function emulatorIssuerBase(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let host: string | undefined;
  try {
    host = new URL(raw).hostname;
  } catch {
    host = undefined;
  }
  if (!host || !EMULATOR_ISSUER_HOSTS.has(host)) {
    new Logger('AuthConfig').warn('Ignoring COGNITO_ISSUER_BASE_URL: host is not a local emulator');
    return undefined;
  }
  return raw.replace(/\/$/, '');
}

@Injectable()
export class AuthConfig {
  public userPoolId: string = process.env.COGNITO_USER_POOL_ID;
  public clientId: string = process.env.COGNITO_CLIENT_ID;
  public region: string = process.env.COGNITO_REGION;
  public authority = `${
    emulatorIssuerBase(process.env.COGNITO_ISSUER_BASE_URL) ??
    `https://cognito-idp.${process.env.COGNITO_REGION}.amazonaws.com`
  }/${process.env.COGNITO_USER_POOL_ID}`;
}
