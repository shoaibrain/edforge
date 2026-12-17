import { withFullRequestPath } from './proxy-event';

describe('withFullRequestPath', () => {
  it('drops the proxy path parameter so routing uses the full event.path', () => {
    const event = { path: '/schools/abc/academic-years', pathParameters: { proxy: 'abc/academic-years' } };
    expect(withFullRequestPath(event)).toEqual({ path: '/schools/abc/academic-years', pathParameters: null });
    expect(event.pathParameters).toEqual({ proxy: 'abc/academic-years' });
  });

  it('keeps other path parameters', () => {
    expect(withFullRequestPath({ path: '/x', pathParameters: { proxy: 'a', token: 't' } }))
      .toEqual({ path: '/x', pathParameters: { token: 't' } });
  });

  it('returns events without a proxy parameter unchanged', () => {
    const explicit = { path: '/calendar-feeds/t', pathParameters: { token: 't' } };
    expect(withFullRequestPath(explicit)).toBe(explicit);
    const sqs = { Records: [] };
    expect(withFullRequestPath(sqs)).toBe(sqs);
  });

  it('feeds serverless-express the full path', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getPathWithQueryStringParams } = require('@codegenie/serverless-express/src/event-sources/utils');
    const event = { path: '/schools/abc/academic-years', pathParameters: { proxy: 'abc/academic-years' }, multiValueQueryStringParameters: null };
    expect(getPathWithQueryStringParams({ event })).toBe('/abc/academic-years');
    expect(getPathWithQueryStringParams({ event: withFullRequestPath(event) })).toBe('/schools/abc/academic-years');
  });
});
