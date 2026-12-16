/**
 * #1943 — gateway credential values never reach the finance table or an API
 * response; they live in SSM SecureString under the caller's tenant.
 */
import { GetParameterCommand, PutParameterCommand } from '@aws-sdk/client-ssm';
import { BadRequestException } from '@nestjs/common';
import { PaymentGatewaysService, MASKED_CREDENTIAL, resolveGatewayConfig } from './payment-gateways.service';
import { GatewaySecretsService, gatewaySecretName } from './gateway-secrets.service';
import type { GatewayConfigEntity } from '../common/entities/gateway-config.entity';

const T = 'tenant-1';
const S = 'school-1';
const context = { tenantId: T, jwtToken: 'jwt', userId: 'user-1', schoolId: S } as any;

function fakeSsm() {
  const store = new Map<string, string>();
  const send = jest.fn(async (cmd: any) => {
    if (cmd instanceof PutParameterCommand) {
      expect(cmd.input.Type).toBe('SecureString');
      store.set(cmd.input.Name!, cmd.input.Value!);
      return {};
    }
    if (cmd instanceof GetParameterCommand) {
      expect(cmd.input.WithDecryption).toBe(true);
      const v = store.get(cmd.input.Name!);
      if (v === undefined) throw Object.assign(new Error('nf'), { name: 'ParameterNotFound' });
      return { Parameter: { Value: v } };
    }
    throw new Error('unexpected command');
  });
  return { store, send };
}

function setup(existing?: Partial<GatewayConfigEntity>) {
  const ssm = fakeSsm();
  const secrets = new GatewaySecretsService();
  secrets.clientFor = async () => ({ send: ssm.send }) as any;
  const writes: any[] = [];
  const ddb = {
    getClient: jest.fn(async () => ({})),
    getItem: jest.fn(async () => existing),
    putItem: jest.fn(async (_c: unknown, item: unknown) => { writes.push(item); }),
    updateItem: jest.fn(async (_c: unknown, _t: string, _k: string, expr: string, values: Record<string, unknown>) => {
      writes.push({ expr, values });
      return { ...existing, credentialKeys: values[':keys'], credentialsRef: values[':ref'], credentials: undefined };
    }),
  } as any;
  return { svc: new PaymentGatewaysService(ddb, secrets), ssm, writes, ddb };
}

const dto = (credentials: Record<string, string>) => ({ isEnabled: true, isTestMode: true, credentials });

describe('payment gateway credentials (#1943)', () => {
  it('creates: values go to SSM SecureString, the row holds names only', async () => {
    const { svc, ssm, writes } = setup();
    const res = await svc.save(S, 'esewa' as any, dto({ merchantCode: 'EPAYTEST', secretKey: 'sk-live-123' }), context);

    const name = gatewaySecretName(T, S, 'esewa');
    expect(JSON.parse(ssm.store.get(name)!)).toEqual({ merchantCode: 'EPAYTEST', secretKey: 'sk-live-123' });
    expect(JSON.stringify(writes)).not.toContain('sk-live-123');
    expect(JSON.stringify(writes)).not.toContain('EPAYTEST');
    expect(writes[0]).toMatchObject({ credentialKeys: ['merchantCode', 'secretKey'], credentialsRef: name });
    expect(writes[0].credentials).toBeUndefined();
    expect(res.credentials).toEqual({ merchantCode: MASKED_CREDENTIAL, secretKey: MASKED_CREDENTIAL });
  });

  it('updates: removes any legacy plaintext map and keeps masked values', async () => {
    const name = gatewaySecretName(T, S, 'khalti');
    const { svc, ssm, writes } = setup({
      tenantId: T, schoolId: S, gateway: 'khalti' as any, version: 3, displayName: 'Khalti', displayOrder: 0,
      credentialKeys: ['publicKey', 'secretKey'], credentialsRef: name,
    });
    ssm.store.set(name, JSON.stringify({ publicKey: 'pk-old', secretKey: 'sk-old' }));

    const res = await svc.save(S, 'khalti' as any, dto({ publicKey: 'pk-new', secretKey: MASKED_CREDENTIAL }), context);

    expect(JSON.parse(ssm.store.get(name)!)).toEqual({ publicKey: 'pk-new', secretKey: 'sk-old' });
    expect(writes[0].expr).toContain('REMOVE credentials');
    expect(JSON.stringify(writes)).not.toMatch(/pk-new|sk-old/);
    expect(res.credentials).toEqual({ publicKey: MASKED_CREDENTIAL, secretKey: MASKED_CREDENTIAL });
  });

  it('getEntity loads values from SSM for the adapter only', async () => {
    const name = gatewaySecretName(T, S, 'esewa');
    const { svc, ssm } = setup({
      tenantId: T, schoolId: S, gateway: 'esewa' as any, isEnabled: true,
      credentialKeys: ['secretKey'], credentialsRef: name,
    });
    ssm.store.set(name, JSON.stringify({ secretKey: 'sk-1' }));
    const resolved = await svc.getEntity(S, 'esewa' as any, context);
    expect(resolved.credentials).toEqual({ secretKey: 'sk-1' });
  });

  it('never uses a legacy plaintext row: an enabled one is refused', () => {
    const row = { gateway: 'esewa', isEnabled: true, credentials: { secretKey: 'plain' } } as any;
    expect(() => resolveGatewayConfig(row, {})).toThrow(BadRequestException);
    const off = resolveGatewayConfig({ ...row, isEnabled: false }, {});
    expect(off.credentials).toEqual({});
  });

  it('admin list shows legacy field names masked, never values', async () => {
    const { svc, ddb } = setup();
    ddb.queryGSI = jest.fn(async () => ({ items: [{ configId: 'c', schoolId: S, gateway: 'esewa', displayOrder: 0, credentials: { secretKey: 'plain' } }] }));
    const [cfg] = await svc.listAll(S, context);
    expect(cfg.credentials).toEqual({ secretKey: MASKED_CREDENTIAL });
  });

  it('rejects ids and field names that could escape the tenant path', async () => {
    expect(() => gatewaySecretName(T, '../other', 'esewa')).toThrow(BadRequestException);
    expect(() => gatewaySecretName(T, S, 'esewa/x')).toThrow(BadRequestException);
    const { svc } = setup();
    await expect(svc.save(S, 'esewa' as any, dto({ 'bad key': 'v' }), context)).rejects.toThrow(BadRequestException);
  });

  it('refuses values over the 4 KB SecureString limit', async () => {
    const { svc } = setup();
    await expect(svc.save(S, 'esewa' as any, dto({ cert: 'x'.repeat(5000) }), context)).rejects.toThrow(BadRequestException);
  });
});
