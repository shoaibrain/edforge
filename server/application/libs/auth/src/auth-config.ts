/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: MIT-0
 */
import { Injectable } from '@nestjs/common';

@Injectable()
export class AuthConfig {
  public userPoolId: string = process.env.COGNITO_USER_POOL_ID;
  public clientId: string = process.env.COGNITO_CLIENT_ID;
  public region: string = process.env.COGNITO_REGION;
  // Local emulators issue tokens under their own base URL; unset everywhere in AWS.
  public authority = process.env.COGNITO_ISSUER_BASE_URL
    ? `${process.env.COGNITO_ISSUER_BASE_URL.replace(/\/$/, '')}/${process.env.COGNITO_USER_POOL_ID}`
    : `https://cognito-idp.${process.env.COGNITO_REGION}.amazonaws.com/${process.env.COGNITO_USER_POOL_ID}`;
}
