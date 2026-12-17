import { App, Stack } from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import { IdentityProvider } from './identity-provider';

/**
 * Sprint 2 — Cognito→SES cutover behind the `sesEnabled` flag.
 *  - S2.2: conditional `withSES` EmailConfiguration (flag ON → DEVELOPER + SourceArn
 *    + config set; OFF → Cognito default).
 *  - S2.1b: import-safety — SES is referenced by STRING, so the per-tenant
 *    standalone synth carries no cross-stack `Fn::ImportValue`.
 *
 * NOTE: the S2.6 sending-authorization grant (PutIdentityPolicy) was moved out
 * of this construct in PR #<NEW> after a 2026-06-19 CFN/IAM eventual-consistency
 * race tore down the SES cutover deploy. Its tests now live in
 * `shared-infra/email-identity.spec.ts` next to the construct that emits it.
 * The flag-OFF "no Custom::AWS" assertion below is preserved: identity-provider
 * itself must remain free of any Custom::AWS resources regardless of flag.
 */
describe('IdentityProvider — SES transport (Sprint 2)', () => {
  function synth (sesEnabled: boolean): Template {
    const app = new App();
    const stack = new Stack(app, 'TenantStack', {
      env: { account: '123456789012', region: 'ap-south-1' },
    });
    new IdentityProvider(stack, 'IdentityProvider', {
      tenantId: 'basic',
      tier: 'BASIC',
      clientAppUrl: 'https://edforge.app',
      corsAllowedOrigins: 'https://edforge.app',
      useFederation: 'false',
      sesEnabled,
      sesFromEmail: 'no-reply@mail.edforge.app',
      sesFromName: 'EdForge',
      sesReplyTo: 'support@edforge.app',
      sesIdentityName: 'mail.edforge.app',
      sesConfigurationSetName: 'edforge-transactional',
    });
    return Template.fromStack(stack);
  }

  describe('flag ON', () => {
    it('routes the pool through SES — DEVELOPER + From + config set (S2.2)', () => {
      synth(true).hasResourceProperties('AWS::Cognito::UserPool', {
        EmailConfiguration: Match.objectLike({
          EmailSendingAccount: 'DEVELOPER',
          ConfigurationSet: 'edforge-transactional',
          From: Match.stringLikeRegexp('no-reply@mail.edforge.app'),
        }),
      });
    });

    it('builds the SourceArn from the verified identity in ap-south-1 (S2.2)', () => {
      const pool = JSON.stringify(synth(true).findResources('AWS::Cognito::UserPool'));
      expect(pool).toContain('identity/mail.edforge.app');
      expect(pool).toContain('ap-south-1');
    });

    it('emits NO Custom::AWS resources — the SES grant lives in shared-infra now (S2.6 placement)', () => {
      // Post-refactor: identity-provider only flips the pool's
      // EmailConfiguration; it does NOT create the PutIdentityPolicy grant.
      // The grant lives in shared-infra/email-identity.ts to eliminate the
      // CFN/IAM eventual-consistency race that bit the 2026-06-19 deploy.
      synth(true).resourceCountIs('Custom::AWS', 0);
    });

    it('references SES by string only — zero Fn::ImportValue (S2.1b)', () => {
      const json = JSON.stringify(synth(true).toJSON());
      expect(json).not.toContain('Fn::ImportValue');
    });
  });

  describe('flag OFF (default)', () => {
    it('leaves the pool on COGNITO_DEFAULT — no DEVELOPER email config (S2.2)', () => {
      const pool = JSON.stringify(synth(false).findResources('AWS::Cognito::UserPool'));
      expect(pool).not.toContain('DEVELOPER');
    });

    it('creates no Custom::AWS resources (S2.6 placement)', () => {
      synth(false).resourceCountIs('Custom::AWS', 0);
    });
  });
});

describe('IdentityProvider — app client attribute permissions (FIN-H.1, S-01)', () => {
  function client (useFederation: string): Record<string, any> {
    const app = new App();
    const stack = new Stack(app, 'TenantStack', {
      env: { account: '123456789012', region: 'ap-south-1' },
    });
    new IdentityProvider(stack, 'IdentityProvider', {
      tenantId: 'basic',
      tier: 'BASIC',
      clientAppUrl: 'https://edforge.app',
      corsAllowedOrigins: 'https://edforge.app',
      useFederation,
      sesEnabled: false,
      sesFromEmail: 'no-reply@mail.edforge.app',
      sesFromName: 'EdForge',
      sesReplyTo: 'support@edforge.app',
      sesIdentityName: 'mail.edforge.app',
      sesConfigurationSetName: 'edforge-transactional',
    });
    const clients = Template.fromStack(stack).findResources('AWS::Cognito::UserPoolClient');
    expect(Object.keys(clients)).toHaveLength(1);
    return Object.values(clients)[0].Properties;
  }

  it.each(['false', 'true'])('writes no custom attribute (useFederation=%s)', (useFederation) => {
    const props = client(useFederation);
    expect(props.WriteAttributes).toEqual(['email']);
    expect(props.WriteAttributes.some((a: string) => a.startsWith('custom:'))).toBe(false);
  });

  it('reads email_verified, so ID tokens carry it for the email fallbacks (FIN-H.4)', () => {
    expect(client('false').ReadAttributes).toContain('email_verified');
    expect(client('false').WriteAttributes).not.toContain('email_verified');
  });

  it('still reads every custom attribute in use, so tokens keep carrying them', () => {
    expect(client('false').ReadAttributes).toEqual(
      expect.arrayContaining(['email', 'custom:tenantId', 'custom:userRole', 'custom:tenantTier', 'custom:tenantName', 'custom:edforgeUserId']),
    );
  });

  it('#1787: no longer puts the unused apiKey attribute in tokens (it stays in the pool schema, which cannot drop it)', () => {
    expect(client('false').ReadAttributes).not.toContain('custom:apiKey');
  });
});

describe('IdentityProvider — trusted IdP parameter (FIN-H.3)', () => {
  it('publishes its pool and client under the tenant IdP path, named by the stack', () => {
    const app = new App();
    const stack = new Stack(app, 'tenant-template-stack-basic', { env: { account: '123456789012', region: 'ap-south-1' } });
    new IdentityProvider(stack, 'IdentityProvider', {
      tenantId: 'basic',
      tier: 'BASIC',
      clientAppUrl: 'https://edforge.app',
      corsAllowedOrigins: 'https://edforge.app',
      useFederation: 'false',
    });
    const template = Template.fromStack(stack);
    const params = Object.values(template.findResources('AWS::SSM::Parameter')).map((r) => r.Properties);
    expect(params).toHaveLength(1);
    expect(params[0].Name).toBe('/edforge/tenant-idp/tenant-template-stack-basic');
    const value = JSON.stringify(params[0].Value);
    const pool = Object.keys(template.findResources('AWS::Cognito::UserPool'))[0];
    const client = Object.keys(template.findResources('AWS::Cognito::UserPoolClient'))[0];
    expect(value).toContain(pool);
    expect(value).toContain(client);
    expect(value).toContain('userPoolId');
    expect(value).toContain('appClientId');
  });
});

describe('IdentityProvider — email change needs verification (FIN-H.4)', () => {
  function pool(useFederation: string) {
    const app = new App();
    const stack = new Stack(app, 'TenantStack', { env: { account: '123456789012', region: 'ap-south-1' } });
    new IdentityProvider(stack, 'IdentityProvider', {
      tenantId: 'basic',
      tier: 'BASIC',
      clientAppUrl: 'https://edforge.app',
      corsAllowedOrigins: 'https://edforge.app',
      useFederation,
    });
    return Object.values(Template.fromStack(stack).findResources('AWS::Cognito::UserPool'))[0].Properties;
  }

  it.each(['true', 'false'])('keeps the original email until the new one is verified (federation %s)', (useFederation) => {
    const props = pool(useFederation);
    expect(props.UserAttributeUpdateSettings).toEqual({ AttributesRequireVerificationBeforeUpdate: ['email'] });
    expect(props.AutoVerifiedAttributes).toEqual(['email']);
  });
});

describe('IdentityProvider — no self sign-up (FIN-H.5)', () => {
  it.each(['true', 'false'])('only admins create users (federation %s)', (useFederation) => {
    const app = new App();
    const stack = new Stack(app, 'TenantStack', { env: { account: '123456789012', region: 'ap-south-1' } });
    new IdentityProvider(stack, 'IdentityProvider', {
      tenantId: 'basic',
      tier: 'BASIC',
      clientAppUrl: 'https://edforge.app',
      corsAllowedOrigins: 'https://edforge.app',
      useFederation,
    });
    const pool = Object.values(Template.fromStack(stack).findResources('AWS::Cognito::UserPool'))[0].Properties;
    expect(pool.AdminCreateUserConfig.AllowAdminCreateUserOnly).toBe(true);
  });
});

describe('IdentityProvider — token lifetime (CORE-9.B03, POL-09)', () => {
  function synth (tokenValidityMinutes?: number): Template {
    const app = new App();
    const stack = new Stack(app, 'TenantStack', { env: { account: '123456789012', region: 'ap-south-1' } });
    new IdentityProvider(stack, 'IdentityProvider', {
      tenantId: 'basic', tier: 'BASIC', clientAppUrl: 'https://edforge.app', corsAllowedOrigins: 'https://edforge.app', useFederation: 'false',
      tokenValidityMinutes,
    });
    return Template.fromStack(stack);
  }

  it('set: the client issues access and ID tokens for that many minutes', () => {
    synth(15).hasResourceProperties('AWS::Cognito::UserPoolClient', {
      AccessTokenValidity: 15,
      IdTokenValidity: 15,
      TokenValidityUnits: Match.objectLike({ AccessToken: 'minutes', IdToken: 'minutes' }),
    });
  });

  it('unset: no lifetime on the client, so Cognito keeps its default', () => {
    const client = Object.values(synth().findResources('AWS::Cognito::UserPoolClient'))[0] as { Properties: Record<string, unknown> };
    expect(client.Properties).not.toHaveProperty('AccessTokenValidity');
    expect(client.Properties).not.toHaveProperty('IdTokenValidity');
  });

  it('#1906: refresh tokens last 7 days whether or not the access lifetime is set', () => {
    for (const t of [synth(15), synth()]) {
      t.hasResourceProperties('AWS::Cognito::UserPoolClient', {
        RefreshTokenValidity: 10080,
        TokenValidityUnits: Match.objectLike({ RefreshToken: 'minutes' }),
      });
    }
  });

  it('the user pool is identical either way, so the change cannot replace it', () => {
    expect(synth(15).findResources('AWS::Cognito::UserPool')).toEqual(synth().findResources('AWS::Cognito::UserPool'));
  });
});

describe('IdentityProvider — pool hardening (CORE-9.B04)', () => {
  function synth (): Template {
    const app = new App();
    const stack = new Stack(app, 'TenantStack', { env: { account: '123456789012', region: 'ap-south-1' } });
    new IdentityProvider(stack, 'IdentityProvider', {
      tenantId: 'basic', tier: 'BASIC', clientAppUrl: 'https://edforge.app', corsAllowedOrigins: 'https://edforge.app', useFederation: 'false',
    });
    return Template.fromStack(stack);
  }

  it('TOTP is an optional second factor; SMS is not offered', () => {
    synth().hasResourceProperties('AWS::Cognito::UserPool', {
      MfaConfiguration: 'OPTIONAL',
      EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
    });
  });

  it('the client offers the code grant only (no implicit grant)', () => {
    synth().hasResourceProperties('AWS::Cognito::UserPoolClient', { AllowedOAuthFlows: ['code'] });
  });

  it('the flows the smoke and local setup use stay: USER_PASSWORD_AUTH and SRP', () => {
    synth().hasResourceProperties('AWS::Cognito::UserPoolClient', {
      ExplicitAuthFlows: Match.arrayWith(['ALLOW_USER_PASSWORD_AUTH', 'ALLOW_USER_SRP_AUTH']),
    });
  });
});
