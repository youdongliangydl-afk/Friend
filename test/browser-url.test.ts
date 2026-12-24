import assert from 'node:assert/strict';
import { test } from 'node:test';
import { browserUrl, explicitBrowserUrl } from '../src/browser-url';

test('browser addresses preserve HTTP(S) and default localhost to HTTP', () => {
  assert.equal(browserUrl(' example.org/docs?q=a#result '), 'https://example.org/docs?q=a#result');
  assert.equal(browserUrl('localhost:8080/a'), 'http://localhost:8080/a');
  assert.equal(browserUrl('127.0.0.1:4173'), 'http://127.0.0.1:4173/');
  assert.equal(browserUrl('[::1]:4173/a'), 'http://[::1]:4173/a');
  assert.equal(browserUrl('example.org:8443/a'), 'https://example.org:8443/a');
  assert.equal(explicitBrowserUrl('HTTP://example.org/a'), 'http://example.org/a');
  assert.equal(explicitBrowserUrl('example.org'), undefined);
});

test('browser addresses reject native schemes, embedded credentials and ambiguous authority', () => {
  for (const url of [null, 'file:///etc/passwd', 'javascript:void(0)', 'data:text/plain,txt', 'blob:https://example.org/id',
    'mailto:user@example.org', '//example.org', '/local/path', 'https://user:password@example.org',
    'https://%75ser@example.org', 'https://@example.org', 'https:///example.org', 'https://first.example\\@second.example',
    'https://exa\nmple.org', 'https://']) {
    assert.throws(() => browserUrl(url));
  }
  assert.equal(explicitBrowserUrl('file:///tmp/fixture'), undefined);
  assert.equal(explicitBrowserUrl('https://user:password@example.org'), undefined);
});
