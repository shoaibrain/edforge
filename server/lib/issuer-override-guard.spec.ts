import * as fs from 'fs';
import * as path from 'path';

/**
 * COGNITO_ISSUER_BASE_URL is for local emulators only (scripts/floci). It also
 * picks where signing keys are fetched from, so no deployed function may carry
 * it. Every function environment comes from the CDK app (bin/, lib/) and
 * service-info.txt, so none of them may name it. A whole-app synth needs
 * Docker and the service bundles, so this checks the sources the synth reads;
 * set FLOCI_CDK_OUT to a cdk.out to check synthesized templates as well.
 */
const VAR = 'COGNITO_ISSUER_BASE_URL';
const SERVER = path.resolve(__dirname, '..');

function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : files(p);
    return /\.(ts|js|json|py|txt)$/.test(e.name) && !/(\.spec\.ts|^test_.*\.py)$/.test(e.name) ? [p] : [];
  });
}

describe(`${VAR} never reaches a deployed function`, () => {
  it('is not named by the CDK app or service-info.txt', () => {
    const sources = [...files(path.join(SERVER, 'bin')), ...files(path.join(SERVER, 'lib')), path.join(SERVER, 'service-info.txt')]
      // The two runtime readers, which only accept emulator hosts.
      .filter((f) => !f.endsWith(path.join('layers', 'cognito', 'cognito_authorizer.py')));
    const offenders = sources.filter((f) => fs.readFileSync(f, 'utf8').includes(VAR)).map((f) => path.relative(SERVER, f));
    expect(offenders).toEqual([]);
  });

  const out = process.env.FLOCI_CDK_OUT;
  (out ? it : it.skip)('is in no synthesized Lambda environment', () => {
    const offenders: string[] = [];
    for (const f of fs.readdirSync(out as string).filter((n) => n.endsWith('.template.json'))) {
      const t = JSON.parse(fs.readFileSync(path.join(out as string, f), 'utf8'));
      for (const [id, r] of Object.entries<any>(t.Resources ?? {})) {
        if (r.Type === 'AWS::Lambda::Function' && VAR in (r.Properties?.Environment?.Variables ?? {})) offenders.push(`${f}:${id}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
