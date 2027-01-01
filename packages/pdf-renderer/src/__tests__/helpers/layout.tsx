/**
 * Where each piece of text lands on the page, from react-pdf's own layout
 * pass. A PDF stream cannot say that two strings were drawn over each other.
 */

import * as React from 'react';
import { pdf, Font } from '@react-pdf/renderer';

// Ships no types, and an `import` would need a declaration file for this one test.
const imported = jest.requireActual('@react-pdf/layout');
const layoutDocument = imported.default ?? imported;

export interface DrawnText {
  text: string;
  page: number;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

async function layoutTree(document: React.ReactElement): Promise<any> {
  const instance = pdf(document) as unknown as { container: { document: unknown } };
  return layoutDocument(instance.container.document, Font);
}

/** The outline of every vector shape drawn, such as a square code. */
export async function drawnPaths(document: React.ReactElement): Promise<string[]> {
  const out: string[] = [];
  const walk = (node: any) => {
    if (node.type === 'PATH') out.push(node.props.d);
    for (const child of node.children ?? []) walk(child);
  };
  walk(await layoutTree(document));
  return out;
}

export async function drawnTexts(document: React.ReactElement): Promise<DrawnText[]> {
  const tree = await layoutTree(document);
  const out: DrawnText[] = [];
  const walk = (node: any, page: number, x: number, y: number) => {
    const left = x + (node.box?.left ?? 0);
    const top = y + (node.box?.top ?? 0);
    if (node.type === 'TEXT' && node.lines?.length) {
      const height = node.lines.reduce((h: number, line: any) => h + line.box.height, 0);
      out.push({
        text: node.lines.map((line: any) => line.string).join('').trim(),
        page,
        left,
        top,
        right: left + node.box.width - (node.box.paddingRight ?? 0),
        bottom: top + height,
      });
      return;
    }
    for (const child of node.children ?? []) walk(child, page, left, top);
  };
  tree.children.forEach((pageNode: any, i: number) => walk(pageNode, i + 1, 0, 0));
  return out;
}

/** Pairs of texts whose lines are drawn over each other. */
export function overlaps(texts: DrawnText[]): string[] {
  const out: string[] = [];
  const clash = 0.5;
  texts.forEach((a, i) => {
    for (const b of texts.slice(i + 1)) {
      if (
        a.page === b.page &&
        Math.min(a.right, b.right) - Math.max(a.left, b.left) > clash &&
        Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > clash
      ) {
        out.push(`${a.text} | ${b.text}`);
      }
    }
  });
  return out;
}
