// Parse into an inert template. Keep only inline, static content. The opaque
// sandbox and the frame's own policy apply even to malformed input.
export function staticTemplate(text: string) {
  const template = document.createElement('template');
  template.innerHTML = text;
  const remove =
    'script,iframe,frame,frameset,meta,base,link,object,embed,portal,video,audio,source,track,template,animate,animateMotion,animateTransform,set,foreignObject,use';
  template.content.querySelectorAll(remove).forEach((n) => n.remove());
  for (const node of template.content.querySelectorAll('*')) {
    for (const a of Array.from(node.attributes)) {
      if (
        /^on|^((xlink:)?href|src(set|doc)?|action|formaction|ping|background|poster|autofocus|target|data|download|contenteditable|autoplay)$/i.test(
          a.name,
        )
      ) {
        if (
          node.localName === 'img' &&
          a.name === 'src' &&
          /^data:image\/(png|jpeg|gif|webp);base64,/i.test(a.value)
        )
          continue;
        node.removeAttribute(a.name);
      }
    }
    if (node.matches('input,textarea,button,select')) node.setAttribute('inert', '');
  }
  return template;
}
export function staticPage(text: string) {
  const template = staticTemplate(text);
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'"><style>html{background:white;scrollbar-width:thin}</style></head><body>${template.innerHTML}</body></html>`;
}

// Two inert versions share one scroll container. Native radios select the
// version and the highlighted element. The host never needs script access to
// untrusted markup, a same-origin exception or an iframe messaging channel.
export function comparisonPage(before: string, after: string) {
  const versions = [staticTemplate(before), staticTemplate(after)];
  const styles: string[] = [];
  const choices: string[] = [];
  const matching = new Map<string, number>();
  const seen = new Set<string>();
  const pages = versions.map((template, version) => {
    // Each page has a separate style scope and its own surrogate root/body.
    // Resolve document selectors without rewriting values or CSS strings.
    for (const style of template.content.querySelectorAll('style')) {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(style.textContent ?? '');
      function scope(rules: CSSRuleList) {
        for (const rule of rules) {
          if (rule instanceof CSSStyleRule)
            rule.selectorText = rule.selectorText.replace(/(^|[\s,>+~])(?:html|:root|body)(?=[\s.:#>+~,\[]|$)/gi,
              (_, prefix, offset, selector) => prefix +
                (selector.slice(offset + prefix.length).toLowerCase().startsWith('body') ? '[data-fr-body]' : ':scope'));
          if (rule instanceof CSSGroupingRule) scope(rule.cssRules);
        }
      }
      scope(sheet.cssRules);
      const css = Array.from(sheet.cssRules, rule => rule.cssText).join('\n').replaceAll('<', '\\3c ');
      styles.push('@scope (.fr-view-' + version + ') {' + css + '}');
      style.remove();
    }
    const nodes = template.content.querySelectorAll<HTMLElement>('button,a,h1,h2,h3,h4,p,li,summary,[role=button]');
    const occurrences = new Map<string, number>();
    for (const node of nodes) {
      if (choices.length >= 240 && !version) break;
      if (node.closest('[inert]') && node.localName !== 'button') continue;
      if (node.querySelector('button,a,p,li,[role=button]')) continue;
      const name = node.localName + ':' + (node.id ? '#' + node.id : node.textContent?.trim().slice(0, 100));
      const occurrence = occurrences.get(name) ?? 0;
      occurrences.set(name, occurrence + 1);
      const key = name + ':' + occurrence;
      const index = matching.get(key) ?? matching.size;
      if (index >= 240) continue;
      if (!matching.has(key)) {
        matching.set(key, index);
        choices.push('<input hidden type="radio" name="fr-pick" id="fr-pick-' + index + '">');
        styles.push('#fr-pick-' + index + ':checked ~ .fr-stage [data-fr-pick="' + index +
          '"] {outline:2px dashed #176bdd !important;outline-offset:-2px !important}');
      }
      if (seen.has(key)) seen.delete(key); else seen.add(key);
      node.setAttribute('data-fr-pick', String(index));
      if (node.localName === 'button') {
        node.removeAttribute('inert');
        node.setAttribute('tabindex', '-1');
        node.setAttribute('type', 'button');
      }
      const label = document.createElement('label');
      label.htmlFor = 'fr-pick-' + index;
      label.setAttribute('aria-label', '选中元素 ' + (node.textContent || node.localName).trim().slice(0, 80));
      label.setAttribute('data-fr-hit', '');
      node.append(label);
    }
    return '<div class="fr-view-' + version + '"><div data-fr-body>' + template.innerHTML + '</div></div>';
  });
  for (const key of seen) {
    const index = matching.get(key);
    styles.push('#fr-pick-' + index + ':checked ~ .fr-info:after {content:"仅在一版中找到该元素"}');
  }
  return `<!doctype html><html lang="zh"><head>
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'">
    <style>
      html,body {height:100%;margin:0;overflow:hidden;background:white}
      body {display:flex;flex-direction:column}
      .fr-stage {flex:1;min-height:0;overflow:auto;display:grid;align-items:start;overflow-anchor:none;scrollbar-width:thin}
      .fr-stage > div {grid-area:1/1;min-width:0;contain:paint}
      [data-fr-body] {margin:8px}
      .fr-bar,.fr-info {display:flex;gap:5px;align-items:center;padding:7px 10px;font:13px/1.45 system-ui;color:#526783;background:#f4f7fc}
      .fr-bar label,.fr-info label {cursor:pointer;padding:5px 9px;border-radius:7px}
      .fr-bar input {position:absolute;opacity:0;pointer-events:none}
      .fr-bar input:checked+label {background:white;color:#175dc4;box-shadow:0 1px 5px #142a501b}
      .fr-bar input:focus-visible+label {outline:2px solid #175dc4}
      .fr-info {font-size:12px}
      .fr-info label {margin-left:auto;color:#175dc4;order:1}
      #fr-clear:checked ~ .fr-info label {visibility:hidden}
      #fr-clear:not(:checked) ~ .fr-info span {display:none}
      .fr-info:after {content:"已选中元素"}
      #fr-clear:checked ~ .fr-info:after {content:""}
      body:has(#fr-before:checked) .fr-view-1,body:has(#fr-after:checked) .fr-view-0 {visibility:hidden;opacity:0;pointer-events:none}
      :where([data-fr-pick]) {position:relative}
      [data-fr-pick] > [data-fr-hit] {all:initial!important;display:block!important;position:absolute!important;inset:0!important;cursor:crosshair!important;z-index:1!important}
      [data-fr-pick]:hover {outline:1px dashed #176bdd;outline-offset:-1px}
      ${styles.join('\n')}
    </style></head><body>
    <div class="fr-bar" role="group" aria-label="网页版本">
      <input id="fr-before" type="radio" name="fr-version"><label for="fr-before">修改前</label>
      <input id="fr-after" type="radio" name="fr-version" checked><label for="fr-after">修改后</label>
    </div>
    <input hidden id="fr-clear" type="radio" name="fr-pick" checked>${choices.join('')}
    <div class="fr-stage">${pages.join('')}</div>
    <div class="fr-info"><span>点选文字或按钮，在两版间核对位置</span><label for="fr-clear">清除选择</label></div>
  </body></html>`;
}

// A sandbox with an opaque origin cannot expose its native scroll position.
// In selection mode pin the initial viewport to a CSS snap point. The host
// supplies only bounded numbers, never scripts, messages or page privileges.
// Use the root scroller (rather than translating the page or growing the
// iframe), so viewport units, media queries and fixed footers stay in place.
export function pinnedStaticPage(page: string, scrollX: number, scrollY: number) {
  const px = (n: number) => Number.isFinite(n) ? Math.max(0, Math.min(1_000_000, Math.round(n))) : 0;
  const style = `<style>
    :root {overflow:hidden!important;scroll-behavior:auto!important;scroll-padding:0!important;scroll-snap-type:both mandatory!important}
    :root * {scroll-snap-align:none!important}
    :root::after {all:initial!important;content:""!important;position:absolute!important;
      top:${px(scrollY)}px!important;left:${px(scrollX)}px!important;
      width:100vw!important;height:100vh!important;pointer-events:none!important;visibility:hidden!important;
      scroll-snap-align:start!important}
  </style>`;
  return page.replace('</head>', style + '</head>');
}
