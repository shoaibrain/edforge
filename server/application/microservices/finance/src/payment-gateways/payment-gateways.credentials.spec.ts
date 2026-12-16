/**
 * #1943 — gateway credential values never reach the finance table or an API
 * response; they live in SSM SecureString under the caller's tenant.
 */
import { DeleteParameterCommand, GetParameterCommand, PutParameterCommand } from '@aws-sdk/client-ssm';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { PaymentGatewaysService, MASKED_CREDENTIAL, resolveGatewayConfig } from './payment-gateways.service';
import { GatewaySecretsService, gatewaySecretBase, isGatewaySecretRef } from './gateway-secrets.service';
import type { GatewayConfigEntity } from '../common/entities/gateway-config.entity';

const T = 'tenant-1';
const S = 'school-1';
const context = { tenantId: T, jwtToken: 'jwt', userId: 'user-1', schoolId: S } as any;
const ref = (g: string, v = '0000000000000001') => `${gatewaySecretBase(T, S, g)}/v${v}`;

function fakeSsm() {
  const store = new Map<string, string>();
  const send = jest.fn(async (cmd: any) => {
    if (cmd instanceof PutParameterCommand) {
      expect(cmd.input.Type).toBe('SecureString');
      expect(cmd.input.Overwrite).toBe(false);
      store.set(cmd.input.Name!, cmd.input.Value!);
      return {};
    }
    if (cmd instanceof GetParameterCommand) {
      expect(cmd.input.WithDecryption).toBe(true);
      const v = store.get(cmd.input.Name!);
      if (v === undefined) throw Object.assign(new Error('nf'), { name: 'ParameterNotFound' });
      return { Parameter: { Value: v } };
    }
    if (cmd instanceof DeleteParameterCommand) {
      store.delete(cmd.input.Name!);
      return {};
    }
    throw new Error('unexpected command');
  });
  return { store, send };
}

function setup(existing?: Partial<GatewayConfigEntity>, opts: { updateFails?: Error } = {}) {
  const ssm = fakeSsm();
  const secrets = new GatewaySecretsService();
  secrets.clientFor = async () => ({ send: ssm.send }) as any;
  const writes: any[] = [];
  const ddb = {
    getClient: jest.fn(async () => ({})),
    getItem: jest.fn(async () => existing),
    putItem: jest.fn(async (_c: unknown, item: unknown, cond?: string) => { writes.push({ item, cond }); }),
    updateItem: jest.fn(async (_c: unknown, _t: string, _k: string, expr: string, values: Record<string, unknown>) => {
      if (opts.updateFails) throw opts.updateFails;
      writes.push({ expr, values });
      return { ...existing, credentialKeys: values[':keys'], credentialsRef: values[':ref'], credentials: undefined };
    }),
  } as any;
  return { svc: new PaymentGatewaysService(ddb, secrets), ssm, writes, ddb };
}

const dto = (credentials: Record<string, string>, isEnabled = true) => ({ isEnabled, isTestMode: true, credentials });
const row = (over: Partial<GatewayConfigEntity>): Partial<GatewayConfigEntity> => ({
  tenantId: T, schoolId: S, gateway: 'khalti' as any, version: 3, displayName: 'Khalti', displayOrder: 0, isEnabled: true, ...over,
});

describe('payment gateway credentials (#1943)', () => {
  it('creates: values go to a new SecureString, the row holds names and the ref only', async () => {
    const { svc, ssm, writes } = setup();
    const res = await svc.save(S, 'esewa' as any, dto({ merchantCode: 'EPAYTEST', secretKey: 'sk-live-123' }), context);

    const [name] = [...ssm.store.keys()];
    expect(isGatewaySecretRef(name, T, S, 'esewa')).toBe(true);
    expect(JSON.parse(ssm.store.get(name)!)).toEqual({ merchantCode: 'EPAYTEST', secretKey: 'sk-live-123' });
    expect(JSON.stringify(writes)).not.toMatch(/sk-live-123|EPAYTEST/);
    expect(writes[0].item).toMatchObject({ credentialKeys: ['merchantCode', 'secretKey'], credentialsRef: name });
    expect(writes[0].item.credentials).toBeUndefined();
    expect(writes[0].cond).toBe('attribute_not_exists(entityKey)');
    expect(res.credentials).toEqual({ merchantCode: MASKED_CREDENTIAL, secretKey: MASKED_CREDENTIAL });
  });

  it('updates: keeps masked values, switches to a new parameter, deletes the old one, removes plaintext', async () => {
    const old = ref('khalti');
    const { svc, ssm, writes } = setup(row({ credentialKeys: ['publicKey', 'secretKey'], credentialsRef: old }));
    ssm.store.set(old, JSON.stringify({ publicKey: 'pk-old', secretKey: 'sk-old' }));

    await svc.save(S, 'khalti' as any, dto({ publicKey: 'pk-new', secretKey: MASKED_CREDENTIAL }), context);

    const newRef = writes[0].values[':ref'];
    expect(newRef).not.toBe(old);
    expect(ssm.store.has(old)).toBe(false);
    expect(JSON.parse(ssm.store.get(newRef)!)).toEqual({ publicKey: 'pk-new', secretKey: 'sk-old' });
    expect(writes[0].expr).toContain('REMOVE credentials');
    expect(JSON.stringify(writes)).not.toMatch(/pk-new|sk-old/);
  });

  it('a masked save of a legacy plaintext row moves its keys to SSM instead of losing them', async () => {
    const { svc, ssm, writes } = setup(row({ credentials: { secretKey: 'plain-sk' } as any }));
    await svc.save(S, 'khalti' as any, dto({ secretKey: MASKED_CREDENTIAL }), context);
    expect(JSON.parse(ssm.store.get(writes[0].values[':ref'])!)).toEqual({ secretKey: 'plain-sk' });
    expect(writes[0].values[':keys']).toEqual(['secretKey']);
  });

  it('a legacy literal mask is not a key, and newer plaintext beats a stale copy', async () => {
    const { svc } = setup(row({ credentials: { secretKey: MASKED_CREDENTIAL } as any }));
    await expect(svc.save(S, 'khalti' as any, dto({ secretKey: MASKED_CREDENTIAL }), context)).rejects.toThrow(BadRequestException);

    const stale = ref('khalti');
    const b = setup(row({ credentials: { secretKey: 'newer' } as any, credentialKeys: ['secretKey'], credentialsRef: stale }));
    b.ssm.store.set(stale, JSON.stringify({ secretKey: 'older' }));
    await b.svc.save(S, 'khalti' as any, dto({ secretKey: MASKED_CREDENTIAL }), context);
    expect(JSON.parse(b.ssm.store.get(b.writes[0].values[':ref'])!)).toEqual({ secretKey: 'newer' });
  });

  it('refuses a masked value it cannot resolve, and enabling with no credentials', async () => {
    const { svc, ssm } = setup(row({ credentialKeys: ['secretKey'] }));
    await expect(svc.save(S, 'khalti' as any, dto({ secretKey: MASKED_CREDENTIAL }), context)).rejects.toThrow(BadRequestException);
    await expect(svc.save(S, 'khalti' as any, dto({}), context)).rejects.toThrow(BadRequestException);
    expect(ssm.store.size).toBe(0);
  });

  it('a losing or failed row update leaves the live keys and cleans up its parameter', async () => {
    const old = ref('khalti');
    const conflict = Object.assign(new Error('cc'), { name: 'ConditionalCheckFailedException' });
    const { svc, ssm } = setup(row({ credentialKeys: ['secretKey'], credentialsRef: old }), { updateFails: conflict });
    ssm.store.set(old, JSON.stringify({ secretKey: 'sk-live' }));
    await expect(svc.save(S, 'khalti' as any, dto({ secretKey: 'sk-new' }), context)).rejects.toThrow(ConflictException);
    expect([...ssm.store.entries()]).toEqual([[old, JSON.stringify({ secretKey: 'sk-live' })]]);
  });

  it('getEntity loads values from the row ref for the adapter only', async () => {
    const r = ref('esewa');
    const { svc, ssm } = setup(row({ gateway: 'esewa' as any, credentialKeys: ['secretKey'], credentialsRef: r }));
    ssm.store.set(r, JSON.stringify({ secretKey: 'sk-1' }));
    const resolved = await svc.getEntity(S, 'esewa' as any, context);
    expect(resolved.credentials).toEqual({ secretKey: 'sk-1' });
  });

  it('refuses a ref that points at another tenant or school', async () => {
    const foreign = `/edforge/payment-gateways/tenant-2/${S}/esewa/v0000000000000001`;
    const { svc } = setup(row({ gateway: 'esewa' as any, credentialKeys: ['secretKey'], credentialsRef: foreign }));
    await expect(svc.getEntity(S, 'esewa' as any, context)).rejects.toThrow(BadRequestException);
  });

  it('never uses a legacy plaintext row: an enabled one is refused', () => {
    const legacy = { gateway: 'esewa', isEnabled: true, credentials: { secretKey: 'plain' } } as any;
    expect(() => resolveGatewayConfig(legacy, {})).toThrow(BadRequestException);
    expect(resolveGatewayConfig({ ...legacy, isEnabled: false }, {}).credentials).toEqual({});
  });

  it('admin list shows legacy field names masked, never values', async () => {
    const { svc, ddb } = setup();
    ddb.queryGSI = jest.fn(async () => ({ items: [{ configId: 'c', schoolId: S, gateway: 'esewa', displayOrder: 0, credentials: { secretKey: 'plain' } }] }));
    const [cfg] = await svc.listAll(S, context);
    expect(cfg.credentials).toEqual({ secretKey: MASKED_CREDENTIAL });
  });

  it('rejects unknown gateways, unsafe ids and field names', async () => {
    expect(() => gatewaySecretBase(T, '../other', 'esewa')).toThrow(BadRequestException);
    expect(() => gatewaySecretBase(T, S, 'esewa/x')).toThrow(BadRequestException);
    const { svc } = setup();
    await expect(svc.save(S, 'notagateway' as any, dto({ k: 'v' }), context)).rejects.toThrow(BadRequestException);
    await expect(svc.save(S, 'esewa' as any, dto({ 'bad key': 'v' }), context)).rejects.toThrow(BadRequestException);
  });

  it('refuses values over the 4 KB SecureString limit', async () => {
    const { svc } = setup();
    await expect(svc.save(S, 'esewa' as any, dto({ cert: 'x'.repeat(5000) }), context)).rejects.toThrow(BadRequestException);
  });
});
