import { listLimit } from './academic-years.controller';

describe('GET /schools/:schoolId/academic-years ?limit (#1479)', () => {
  it.each([
    [undefined, 20], ['', 20], ['abc', 20], ['0', 20], ['-3', 20], ['2.5', 20],
    ['1', 1], ['20', 20], ['200', 200], ['5000', 200],
  ])('limit=%p reads %p', (raw, expected) => {
    expect(listLimit(raw as string | undefined)).toBe(expected);
  });
});
