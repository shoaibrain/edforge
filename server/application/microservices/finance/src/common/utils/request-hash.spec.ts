import { canonicalJson, requestHash } from './request-hash';

describe('request hash', () => {
  it('ignores key order at every depth', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: 'z' } })).toBe(
      canonicalJson({ a: { c: 'z', d: [1, { x: 1, y: 2 }] }, b: 1 }),
    );
    expect(requestHash({ amount: 500, invoiceId: 'i' })).toBe(requestHash({ invoiceId: 'i', amount: 500 }));
  });

  it('drops undefined members but keeps null', () => {
    expect(canonicalJson({ a: undefined, b: null })).toBe('{"b":null}');
  });

  it('differs when any value differs, including array order', () => {
    expect(requestHash({ amount: 500 })).not.toBe(requestHash({ amount: 300 }));
    expect(requestHash({ ids: [1, 2] })).not.toBe(requestHash({ ids: [2, 1] }));
    expect(requestHash({ amount: 500 })).not.toBe(requestHash({ amount: '500' }));
  });
});
