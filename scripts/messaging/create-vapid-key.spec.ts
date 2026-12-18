import { putParameterInput } from './create-vapid-key';

describe('create-vapid-key', () => {
  it('writes a standard-tier SecureString under the fixed name, with no overwrite flag', () => {
    const input = JSON.parse(putParameterInput({ publicKey: 'pub', privateKey: 'priv' }));
    expect(input).toMatchObject({ Name: '/edforge/messaging/vapid', Type: 'SecureString', Tier: 'Standard' });
    expect(input.Overwrite).toBeUndefined();
    expect(JSON.parse(input.Value)).toEqual({ publicKey: 'pub', privateKey: 'priv' });
  });
});

describe('create-vapid-key main', () => {
  const cp = require('child_process');
  const fs = require('fs');
  afterEach(() => jest.restoreAllMocks());

  function run(status: number, stderr = '') {
    let seenPath = '';
    let seenMode = 0;
    let seenBody = '';
    const spy = jest.spyOn(cp, 'spawnSync').mockImplementation(((_cmd: string, args: string[]) => {
      seenPath = args[args.indexOf('--cli-input-json') + 1].replace(/^file:\/\//, '');
      seenMode = fs.statSync(seenPath).mode & 0o777;
      seenBody = fs.readFileSync(seenPath, 'utf8');
      return { status, stderr, stdout: '' };
    }) as never);
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const code = require('./create-vapid-key').main();
    return { code, spy, log, err, seenPath, seenMode, seenBody };
  }

  it('hands the CLI a private file path (not /dev/stdin), removes it afterwards, and prints only the public key', () => {
    const r = run(0);
    expect(r.code).toBe(0);
    expect(r.seenPath).not.toBe('/dev/stdin');
    expect(r.seenMode).toBe(0o600);
    expect(fs.existsSync(r.seenPath)).toBe(false);
    const priv = JSON.parse(JSON.parse(r.seenBody).Value).privateKey;
    expect(r.log.mock.calls.join(' ')).not.toContain(priv);
  });

  it('removes the file and refuses to overwrite when the parameter exists', () => {
    const r = run(254, 'An error occurred (ParameterAlreadyExists)');
    expect(r.code).toBe(2);
    expect(fs.existsSync(r.seenPath)).toBe(false);
    expect(r.spy.mock.calls[0][1]).not.toContain('--overwrite');
  });
});
