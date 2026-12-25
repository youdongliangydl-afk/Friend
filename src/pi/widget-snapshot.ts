// Serialized with bootCard. Runs only in the opaque frame, never in the desktop document.
// Rasterize a detached copy, not the chat viewport or a second run of the model's script.
export async function captureWidget(vector: boolean, marker?: string) {
  const body = document.body;
  if (body.getElementsByTagName('*').length > 12000) throw Error('size');
  if (vector) {
    const charts = [...body.querySelectorAll('svg')].filter(
      (svg) => !svg.ownerSVGElement && svg.checkVisibility() && svg.clientWidth && svg.clientHeight,
    );
    if (!charts.length) throw Error('svg');
    const boxes = charts.map((svg) => svg.getBoundingClientRect());
    const x = Math.min(...boxes.map((b) => b.left));
    const y = Math.min(...boxes.map((b) => b.top));
    const width = Math.ceil(Math.max(...boxes.map((b) => b.right)) - x);
    const height = Math.ceil(Math.max(...boxes.map((b) => b.bottom)) - y);
    const paints = [
      'fill',
      'fill-opacity',
      'fill-rule',
      'stroke',
      'stroke-width',
      'stroke-opacity',
      'stroke-linecap',
      'stroke-linejoin',
      'stroke-dasharray',
      'stroke-dashoffset',
      'opacity',
      'color',
      'stop-color',
      'stop-opacity',
      'font-family',
      'font-size',
      'font-weight',
      'font-style',
      'text-anchor',
      'dominant-baseline',
      'visibility',
      'marker-start',
      'marker-mid',
      'marker-end',
      'clip-path',
      'vector-effect',
    ];
    // The desktop accepts only a small static SVG vocabulary and escapes all text itself.
    function project(node: Element, level: number): unknown {
      if (level > 48) throw Error('size');
      const attrs: Record<string, string> = Object.create(null);
      const style = getComputedStyle(node);
      for (const attr of node.attributes) {
        if (attr.name !== 'style' && attr.name !== 'class') attrs[attr.name] = attr.value;
      }
      const parent = node.parentElement && getComputedStyle(node.parentElement);
      for (const prop of paints) {
        const value = style.getPropertyValue(prop);
        if (
          value &&
          (level === 0 ||
            attrs[prop] !== undefined ||
            value !== parent?.getPropertyValue(prop) ||
            (value !== '1' && prop === 'opacity'))
        ) {
          attrs[prop] = value.replace(
            /url\(["']?(?:friend-widget:\/\/local\/card)?(#[^"')]+)["']?\)/g,
            'url($1)',
          );
        }
      }
      if (style.display === 'none') attrs.display = 'none';
      if (level && node instanceof SVGGraphicsElement && style.transform !== 'none') {
        const [ox, oy] = style.transformOrigin.split(' ').map(parseFloat);
        const m = new DOMMatrix()
          .translate(ox, oy)
          .multiply(new DOMMatrix(style.transform))
          .translate(-ox, -oy);
        if (m.is2D) attrs.transform = m.toString();
      }
      const children: unknown[] = [];
      for (const child of node.childNodes) {
        if (child instanceof SVGElement) children.push(project(child, level + 1));
        else if (child instanceof Text && child.data.trim()) children.push(child.data);
      }
      if (!level) {
        const bounds = node.getBoundingClientRect();
        Object.assign(attrs, {
          x: String(bounds.left - x),
          y: String(bounds.top - y),
          width: String(bounds.width),
          height: String(bounds.height),
        });
      }
      return { tag: node.localName, attrs, children };
    }
    return {
      tag: 'svg',
      attrs: { width: String(width), height: String(height), viewBox: '0 0 ' + width + ' ' + height },
      children: charts.map((chart) => project(chart, 0)),
    };
  }

  const width = Math.max(document.documentElement.clientWidth, body.scrollWidth);
  // The serialized document preserves body margins. Include its offset or
  // bottom readouts may be cropped in the audit bitmap and the PNG export.
  const bounds = body.getBoundingClientRect();
  const height =
    Math.ceil(
      Math.max(
        bounds.bottom,
        Math.max(0, bounds.top) + body.scrollHeight,
        document.documentElement.scrollHeight > document.documentElement.clientHeight
          ? document.documentElement.scrollHeight
          : 0,
      ),
    ) + (marker && bounds.height > 0 ? 8 : 0);
  if (!width || !height || width > 8192 || height > 8192 || width * height > 16_000_000) throw Error('size');
  const root = document.documentElement.cloneNode(true) as HTMLElement;
  const originals = document.querySelectorAll('input,select,textarea,canvas');
  root.querySelectorAll('input,select,textarea,canvas').forEach((target, i) => {
    const field = originals[i];
    if (field instanceof HTMLInputElement) {
      target.setAttribute('value', field.type === 'password' ? '' : field.value);
      target.toggleAttribute('checked', field.checked);
    } else if (field instanceof HTMLSelectElement) {
      target.querySelectorAll('option').forEach((option, j) => {
        option.toggleAttribute('selected', field.options[j].selected);
      });
    } else if (field instanceof HTMLTextAreaElement) target.textContent = field.value;
    else if (field instanceof HTMLCanvasElement && field.width && field.height) {
      const img = document.createElement('img');
      img.src = field.toDataURL('image/png');
      const css = getComputedStyle(field);
      for (const key of css) img.style.setProperty(key, css.getPropertyValue(key));
      target.replaceWith(img);
    }
  });
  for (const node of root.querySelectorAll('*')) {
    for (const name of node.getAttributeNames()) if (/^on/i.test(name)) node.removeAttribute(name);
  }
  // Freeze CSS media queries and animations at the moment of the click.
  const sheets = [...document.styleSheets];
  root.querySelectorAll('style').forEach((element, i) => {
    if (sheets[i]) element.textContent = [...sheets[i].cssRules].map((rule) => rule.cssText).join('\n');
  });
  for (const animation of document.getAnimations()) {
    if (animation instanceof CSSTransition || !(animation.effect instanceof KeyframeEffect)) continue;
    const target = animation.effect.target;
    if (!target) continue;
    const path: number[] = [];
    for (let el = target; el.parentElement; el = el.parentElement)
      path.unshift([...el.parentElement.children].indexOf(el));
    const clone = path.reduce<Element | undefined>((el, index) => el?.children[index], root);
    if (!(clone instanceof HTMLElement || clone instanceof SVGElement) || clone.tagName !== target.tagName)
      continue;
    const css = getComputedStyle(target);
    for (const frame of animation.effect.getKeyframes()) {
      for (const key of Object.keys(frame)) {
        const prop = key.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
        if (css.getPropertyValue(prop)) clone.style.setProperty(prop, css.getPropertyValue(prop), 'important');
      }
    }
    clone.style.setProperty('animation', 'none', 'important');
  }
  root.querySelectorAll('script,iframe,object,embed,link,meta,base').forEach((node) => node.remove());
  const freeze = document.createElement('style');
  freeze.textContent = '*{transition:none!important}';
  root.querySelector('head')?.append(freeze);
  const xml = new XMLSerializer().serializeToString(root);
  if (xml.length > 12_000_000) throw Error('size');
  const source =
    '<svg xmlns="http://www.w3.org/2000/svg" width="' +
    width +
    '" height="' +
    height +
    '"><foreignObject width="100%" height="100%">' +
    xml +
    '</foreignObject></svg>';
  const image = new Image();
  image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(source);
  await image.decode();
  const scale = Math.min(2, 8192 / Math.max(width, height), Math.sqrt(16_000_000 / (width * height)));
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(width * scale);
  canvas.height = Math.floor(height * scale);
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = getComputedStyle(document.documentElement).colorScheme === 'dark' ? '#202124' : '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  if (marker) {
    // The reference number is drawn only into the disposable audit bitmap.
    // Its value is withheld from the model's text input.
    const preview = document.createElement('canvas');
    const k = Math.min(1, 820 / canvas.width, 1080 / canvas.height);
    const w = (preview.width = Math.max(100, Math.floor(canvas.width * k)));
    const h = Math.max(1, Math.floor(canvas.height * k));
    preview.height = h + 38;
    const g = preview.getContext('2d')!;
    g.drawImage(canvas, 0, 0, w, h);
    const pixels = g.getImageData(0, 0, w, h).data;
    // Equal-luminance colours may still form a perfectly visible diagram.
    let blank = true;
    for (let i = 4; i < pixels.length && blank; i += 4) {
      blank =
        Math.abs(pixels[i] - pixels[0]) < 3 &&
        Math.abs(pixels[i + 1] - pixels[1]) < 3 &&
        Math.abs(pixels[i + 2] - pixels[2]) < 3;
    }
    g.fillStyle = 'white';
    g.fillRect(0, h, w, 38);
    g.fillStyle = 'black';
    g.font = 'bold 25px monospace';
    g.fillText(marker, 12, h + 28);
    return { jpeg: preview.toDataURL('image/jpeg', 0.87).split(',')[1], marker, blank };
  }
  const png = canvas.toDataURL('image/png');
  if (png.length > 24_000_000) throw Error('size');
  return png;
}
