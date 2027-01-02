import { readdirSync, readFileSync } from 'fs';
import { join, relative, resolve, sep } from 'path';
import * as ts from 'typescript';

const repo = resolve(__dirname, '../../../../../../..');
/** Everything that can write the identity table. Academics and finance cannot, and use the word for other things. */
const ROOTS = ['server/application/microservices/identity/src', 'server/application/libs', 'server/lib', 'scripts'];
const IDENTITY = 'server/application/microservices/identity/src/common';
const WRITER = `${IDENTITY}/services/person-link.ts`;
/** Files that name the link without writing it, each with its reason. */
const ALLOWED: Record<string, string> = {
  [`${IDENTITY}/entities/base.entity.ts`]: 'key builder',
  [`${IDENTITY}/entities/person.entity.ts`]: 'type',
  [`${IDENTITY}/entities/user.entity.ts`]: 'type',
  [`${IDENTITY}/entities/staff.entity.ts`]: 'type',
  'scripts/operations/staff-duplicate-remove.ts': 'reads: refuses to remove a linked record',
  'scripts/smoke-tests/post-deploy-batch3.ts': 'an attendance device owner, not this link',
};

/** Lines of `source` that name the person link or its row. */
function personMentions(source: string): number[] {
  const file = ts.createSourceFile('f.ts', source, ts.ScriptTarget.Latest, true);
  const lines: number[] = [];
  const visit = (node: ts.Node) => {
    const text = ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)
      ? node.text
      : undefined;
    const named = ts.isIdentifier(node) && node.text === 'personId';
    const key = ts.isPropertyAccessExpression(node) && node.getText() === 'EntityKeyBuilder.person';
    if (named || key || (text !== undefined && /\bpersonId\b|PERSON#|^PERSON$/.test(text))) {
      lines.push(file.getLineAndCharacterOfPosition(node.getStart()).line + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return lines;
}

function sources(dir: string): string[] {
  return readdirSync(join(repo, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return /^(node_modules|dist|dist-lambda|cdk\.out|__tests__|test)$/.test(entry.name) ? [] : sources(path);
    return /\.tsx?$/.test(entry.name) && !/\.(spec|test|d)\.tsx?$/.test(entry.name) ? [relative(repo, join(repo, path)).split(sep).join('/')] : [];
  });
}

describe('the person link has one writer', () => {
  it('finds every way of writing it', () => {
    for (const planted of [
      "const row = { personId: 'p1' };",
      'const row = { personId };',
      'user.personId = id;',
      "const e = 'SET personId = :p';",
      'const e = `SET personId = :p, ${rest}`;',
      "const names = { '#p': 'personId' };",
      'const key = EntityKeyBuilder.person(id);',
      'const key = `PERSON#${id}`;',
      "const row = { entityType: 'PERSON' };",
    ]) {
      expect([planted, personMentions(planted).length > 0]).toEqual([planted, true]);
    }
  });

  it('is named by no other code', () => {
    const found = ROOTS.flatMap(sources)
      .filter((path) => path !== WRITER && !Object.keys(ALLOWED).some((a) => path === a || path.startsWith(`${a}/`)))
      .flatMap((path) => personMentions(readFileSync(join(repo, path), 'utf8')).map((line) => `${path}:${line}`));
    // To read the link elsewhere, add the file to ALLOWED with its reason. To write it, call personLink.
    expect(found).toEqual([]);
  });
});
