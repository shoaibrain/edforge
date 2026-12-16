import { AuthConfig } from './auth-config';

describe('AuthConfig.authority', () => {
  const saved = { ...process.env };

  beforeEach(() => {
    process.env.COGNITO_REGION = 'ap-south-1';
    process.env.COGNITO_USER_POOL_ID = 'ap-south-1_POOL';
  });

  afterEach(() => {
    process.env = { ...saved };
  });

  it('is the AWS Cognito issuer when no base URL is set', () => {
    delete process.env.COGNITO_ISSUER_BASE_URL;
    expect(new AuthConfig().authority).toBe('https://cognito-idp.ap-south-1.amazonaws.com/ap-south-1_POOL');
  });

  it('follows a local emulator base URL', () => {
    process.env.COGNITO_ISSUER_BASE_URL = 'https://floci:4566/';
    expect(new AuthConfig().authority).toBe('https://floci:4566/ap-south-1_POOL');
  });

  it.each(['https://evil.example.com', 'https://floci.example.com', 'https://localhost.evil.com', 'not a url'])(
    'ignores a base URL whose host is not a local emulator (%s)',
    (value) => {
      process.env.COGNITO_ISSUER_BASE_URL = value;
      expect(new AuthConfig().authority).toBe('https://cognito-idp.ap-south-1.amazonaws.com/ap-south-1_POOL');
    },
  );
});
