import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Markdown } from '../src/renderer/ui';

test('Pi Markdown keeps public links and inert local or dangerous targets', () => {
  const html = renderToStaticMarkup(
    createElement(Markdown, {
      text: '[source](https://example.org/page) [local](file:///etc/passwd) [unsafe](javascript:alert(1))',
      onOpenUrl: () => {},
    }),
  );
  assert.match(html, /href="https:\/\/example\.org\/page"/);
  assert.doesNotMatch(html, /href="(?:file|javascript):/);
  assert.match(html, />local</);
});
