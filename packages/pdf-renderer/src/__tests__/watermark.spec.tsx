import * as React from 'react';
import { Document, Page } from '@react-pdf/renderer';
import { Watermark } from '../primitives/Watermark';
import { registerFonts } from '../core/fonts';
import { drawnTexts } from './helpers/layout';

beforeAll(() => registerFonts());

it.each(['A4', 'A5'] as const)('keeps CANCELLED on one line on %s', async (size) => {
  const texts = await drawnTexts(
    <Document>
      <Page size={size}>
        <Watermark text="CANCELLED" />
      </Page>
    </Document>,
  );
  expect(texts.map((t) => t.text)).toEqual(['CANCELLED']);
  const [word] = texts;
  expect(word.bottom - word.top).toBeLessThan(160);
});
