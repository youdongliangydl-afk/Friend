import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';

export function codeLanguage(path: string) {
  if (/\.[cm]?[jt]sx?$/i.test(path)) {
    return javascript({ typescript: /\.[cm]?tsx?$/i.test(path), jsx: /[jt]sx$/i.test(path) });
  }
  if (/\.json$/i.test(path)) return json();
  if (/\.css$/i.test(path)) return css();
  if (/\.html?$/i.test(path)) return html();
  if (/\.(?:md|markdown)$/i.test(path)) return markdown();
}
