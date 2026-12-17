import cf from 'cloudfront';

const kvs = cf.kvs();
const RELEASE = /^[0-9a-f]{7,40}$/;
const PREVIEW_HOST = /^pr-([0-9]{1,6})\./;
const HAS_EXTENSION = /\.[A-Za-z0-9]+$/;

async function handler(event) {
  const request = event.request;
  const host = (request.headers.host && request.headers.host.value) || '';
  const preview = PREVIEW_DOMAIN_SUFFIX && host.endsWith(PREVIEW_DOMAIN_SUFFIX) ? PREVIEW_HOST.exec(host) : null;

  let prefix;
  if (preview) {
    prefix = 'previews/pr-' + preview[1];
  } else {
    let active;
    try {
      active = await kvs.get('active');
    } catch (err) {
      active = '';
    }
    if (!RELEASE.test(active)) {
      return { statusCode: 503, statusDescription: 'Service Unavailable', headers: { 'cache-control': { value: 'no-store' } } };
    }
    prefix = 'releases/' + active;
  }

  let uri = request.uri;
  if (uri.indexOf('..') !== -1 || uri.indexOf('//') !== -1) {
    return { statusCode: 400, statusDescription: 'Bad Request', headers: { 'cache-control': { value: 'no-store' } } };
  }
  if (uri === '/' || !HAS_EXTENSION.test(uri)) uri = '/index.html';
  request.uri = '/' + prefix + uri;
  return request;
}
