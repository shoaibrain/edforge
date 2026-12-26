/**
 * Fixes a fault in the PDF engine's text layout that prints Nepali wrong: the
 * last marks of some words are never drawn (राई prints as राइ).
 *
 * The font draws ई and ऐ with one glyph more than they have characters.
 * @react-pdf/textkit counts glyphs by their characters, so it cuts a run short
 * by the extra one.
 *
 * textkit lives in node_modules, so this edits it in place. It runs from the
 * package's build, its tests and scripts/build-lambda.sh, is safe to run again,
 * and fails when textkit no longer holds the code it expects. No newer release
 * fixes this without moving to @react-pdf/renderer 4.
 */
const fs = require('fs');
const path = require('path');

// A slice that reaches the end of a run keeps all of the run's glyphs.
const FIND = 'var endIndex = glyphIndexAt(end, run);';
const PUT = 'var endIndex = end >= run.end - run.start ? (run.glyphs || []).length : glyphIndexAt(end, run);';

function patch(file) {
  const source = fs.readFileSync(file, 'utf8');
  if (source.includes(PUT)) return;
  if (source.split(FIND).length !== 2) {
    throw new Error(`patch-text-layout: expected one "${FIND}" in ${file}; check textkit's version`);
  }
  fs.writeFileSync(file, source.replace(FIND, () => PUT));
}

function run() {
  const lib = path.dirname(require.resolve('@react-pdf/textkit'));
  patch(path.join(lib, 'textkit.cjs'));
  patch(path.join(lib, 'textkit.js'));
}

module.exports = run;
if (require.main === module) run();
