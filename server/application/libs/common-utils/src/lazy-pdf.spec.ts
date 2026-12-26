import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '../../..');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules' || entry.name === 'dist') return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry.name) && !/\.(spec|test|d)\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

/** An `import` or re-export that survives compilation, so it loads the package at start-up. */
const EAGER = /^(?:import|export)\s+(?!type[\s{])(?:[^;'"()=]*?\sfrom\s+)?['"](?:@aibrains\/pdf-renderer|@react-pdf\/renderer|pdf-lib)['"]/m;

describe('PDF libraries are loaded on first use', () => {
  it('no service or lib source imports them at the top of a file', () => {
    const offenders = [...sources(join(ROOT, 'microservices')), ...sources(join(ROOT, 'libs'))].filter((file) =>
      EAGER.test(readFileSync(file, 'utf8')),
    );
    expect(offenders.map((file) => file.slice(ROOT.length + 1))).toEqual([]);
  });

  it('the check catches each way of loading them', () => {
    for (const line of [
      "import { renderIdCardPdf } from '@aibrains/pdf-renderer';",
      "import {\n  Document,\n} from '@react-pdf/renderer';",
      "import * as pdf from 'pdf-lib';",
      "export * from '@aibrains/pdf-renderer';",
    ]) {
      expect(line).toMatch(EAGER);
    }
    expect("import type { DocType } from '@aibrains/pdf-renderer';").not.toMatch(EAGER);
  });
});
