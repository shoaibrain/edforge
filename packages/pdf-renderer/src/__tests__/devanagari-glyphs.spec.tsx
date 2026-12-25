/**
 * Every glyph shaped for a Nepali word must reach the page. Extracted text
 * cannot show this: it reports ई even where the page draws इ.
 */
import * as React from 'react';
import { inflateSync } from 'zlib';
import { Document, Page, Text, View, renderToBuffer } from '@react-pdf/renderer';
import { registerFonts, pickFontFamily } from '../core/fonts';

/** Glyphs the page draws: the 4-hex-digit codes in each <...> of a content stream. */
function drawnGlyphs(pdf: Buffer): number {
  let n = 0;
  for (const m of pdf.toString('latin1').matchAll(/stream\n([\s\S]*?)\nendstream/g)) {
    let body: string;
    try {
      body = inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1');
    } catch {
      continue;
    }
    if (!/\bBT\b/.test(body) || !/\bTf\b/.test(body)) continue;
    for (const hex of body.matchAll(/<([0-9a-fA-F]+)>/g)) n += hex[1].length / 4;
  }
  return n;
}

async function draws(text: string, width = 400): Promise<number> {
  const pdf = await renderToBuffer(
    <Document>
      <Page size="A4">
        <View style={{ width }}>
          <Text style={{ fontFamily: pickFontFamily(text), fontSize: 12 }}>{text}</Text>
        </View>
      </Page>
    </Document>,
  );
  return drawnGlyphs(pdf);
}

describe('Devanagari words print every glyph', () => {
  beforeAll(() => registerFonts());

  // The order is the test: a reph (शर्मा) and a split vowel (राई) share a glyph,
  // and whichever was shaped first used to decide what later words lost.
  it.each([
    ['शर्मा', 4],
    ['राई', 4],
    ['भट्टराई', 6],
    ['ऐन', 3],
    ['आईडी', 5],
    ['कर्म', 3],
    ['सुनिता राई', 11],
  ])('%s draws %i glyphs', async (word, glyphs) => {
    expect(await draws(word)).toBe(glyphs);
  });

  // A line that wraps after such a word cuts the run in the middle of it.
  it.each([
    ['राई', 'थापा'],
    ['भट्टराई', 'शर्मा'],
    ['ऐश्वर्य', 'आई'],
    ['शर्मा', 'राई'],
  ])('keeps every glyph when %s %s wraps onto two lines', async (first, second) => {
    // Both words and the space between them.
    const whole = (await draws(first)) + 1 + (await draws(second));
    expect(await draws(`${first} ${second}`, 40)).toBe(whole);
  });
});
